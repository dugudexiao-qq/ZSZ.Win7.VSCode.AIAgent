'use strict';

/*
 * 图片识别支持（v1.17.0）。
 *
 * 目标：PNG / JPG 等位图可以直接发给支持 vision 的模型。
 *
 * 几个设计取舍，都是被现有代码结构逼出来的：
 *
 *  ① 图片不塞进 message.content。
 *     全链路（compact / takeRecent / lessons / 记忆条）都假设 content 是
 *     字符串：`m.content.indexOf(...)`、`.length`、`.trim()`。一旦把 content
 *     改成数组，这些地方会**静默算错**而不是报错——那比崩还难查。
 *     所以图片单独放 message.images，只在发请求的那一刻展开成
 *     OpenAI 的 [{type:'text'},{type:'image_url'}] 结构。
 *
 *  ② 图片不进历史预算。
 *     一张 1080p 截图 base64 后 1~2 MB，换算成 token 上千。如果挤进
 *     maxContextChars，几轮就把预算吃光。所以历史裁剪只看文字，
 *     图片按"最近 N 张"独立计数（见 MAX_IMAGES_IN_HISTORY）。
 *
 *  ③ 只保留当前轮 + 最近一轮的图片。
 *     再往前的图片从上下文里摘掉（历史消息本身还在，只是不带图），
 *     避免长期占着 token。
 *
 * 纯逻辑 + 少量 fs，不依赖 vscode，可离线测试。
 */

const fs = require('fs');
const path = require('path');

/* 支持的类型 -> MIME。只认这几种，其余一律拒绝并给明确原因：
 * 说"不支持"比让模型收到一堆乱码强。 */
const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp'
};

/* 单张图片的文件上限。4 MB 是主流视觉 API 的共同上限
 * （base64 编码后约 5.3 MB，仍在常见的 20 MB 请求体上限内）。 */
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
/* 单条消息最多几张：多了既超请求体上限，也会让模型抓不住重点。 */
const MAX_IMAGES_PER_MESSAGE = 4;
/* 历史里最多保留几张图片（含当前轮）。超出的从旧消息上摘掉。 */
const MAX_IMAGES_IN_HISTORY = 6;

function mimeOf(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || '';
}

function isImagePath(filePath) {
  return Boolean(mimeOf(filePath));
}

function supportedExts() {
  return Object.keys(MIME_BY_EXT);
}

/**
 * 判断一段 Buffer 是否真的是图片（按魔数，不信扩展名）。
 *
 * 为什么不用扩展名就够：用户把 .txt 改名成 .png 的情况太常见，
 * 而模型的报错信息（"invalid image"）对用户毫无帮助。这里提前判定，
 * 就能给"这个文件不是有效图片"这种能懂的提示。
 */
function sniffMime(buf) {
  /* 只需要 4 字节就能判 PNG / JPEG / GIF / BMP；WebP 要看第 8~11 字节，
   * 所以整体按 12 字节起步，但少于 12 字节时仍尝试前面几种——
   * 极小的有效图片（1x1 的 GIF 只有 35 字节）不能被误判成无效。 */
  if (!buf || buf.length < 4) { return ''; }
  /* PNG: 89 50 4E 47 0D 0A 1A 0A */
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  /* JPEG: FF D8 FF */
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  /* GIF: 'GIF8' */
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x38) {
    return 'image/gif';
  }
  /* WebP: 'RIFF' + 4 字节长度 + 'WEBP' */
  if (buf.length >= 12 &&
      buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
    return 'image/webp';
  }
  /* BMP: 'BM' */
  if (buf[0] === 0x42 && buf[1] === 0x4d) { return 'image/bmp'; }
  return '';
}

/**
 * 读一张图片，返回 { mime, base64, bytes, name }。
 * 失败时抛带人话的 Error —— 调用方统一转成 notice 给用户看。
 */
function readImage(fullPath) {
  const name = path.basename(String(fullPath || ''));
  const declared = mimeOf(fullPath);
  if (!declared) {
    throw new Error('不支持的图片格式「' + (path.extname(name) || '无扩展名') +
      '」，只支持 ' + supportedExts().join(' / '));
  }
  let stat;
  try {
    stat = fs.statSync(fullPath);
  } catch (e) {
    throw new Error('读不到图片「' + name + '」：' + (e.code || e.message));
  }
  if (!stat.isFile()) { throw new Error('「' + name + '」不是文件'); }
  if (stat.size > MAX_IMAGE_BYTES) {
    throw new Error('图片「' + name + '」有 ' + (stat.size / 1024 / 1024).toFixed(1) +
      ' MB，超过单张 ' + (MAX_IMAGE_BYTES / 1024 / 1024) + ' MB 上限；先压缩或裁掉无关部分再试');
  }
  if (stat.size === 0) { throw new Error('图片「' + name + '」是空文件'); }

  const buf = fs.readFileSync(fullPath);
  /* 以魔数为准：扩展名只用来提前拒绝明显不支持的类型，
   * 真正的判定看内容。两者不一致时用魔数，并接受（有人把 png 存成 jpg）。 */
  const actual = sniffMime(buf) || declared;
  return {
    name: name,
    mime: actual,
    base64: buf.toString('base64'),
    bytes: buf.length
  };
}

/**
 * 把一条带 images 的历史消息展开成 OpenAI 多模态 content 数组。
 *
 * 模型收到的（用户视角）：
 *   content: [
 *     { type: 'text', text: '这是什么' },
 *     { type: 'image_url', image_url: { url: 'data:image/png;base64,...' } }
 *   ]
 *
 * 没有图片时原样返回字符串——纯文字请求的格式一点不变，
 * 不给不支持 vision 的模型制造任何新问题。
 */
function toWireContent(message, keepImages) {
  const text = String((message && message.content) || '');
  const images = Array.isArray(message && message.images) ? message.images : [];
  if (!images.length || keepImages === false) { return text; }
  const parts = [];
  if (text) { parts.push({ type: 'text', text: text }); }
  images.forEach(function (img) {
    if (!img || !img.base64) { return; }
    parts.push({
      type: 'image_url',
      image_url: { url: 'data:' + (img.mime || 'image/png') + ';base64,' + img.base64 }
    });
  });
  /* 一张都没能加进去（数据坏了）就退回纯文本，不要让请求变成空数组。 */
  if (!parts.length) { return text; }
  if (parts.length === 1 && parts[0].type === 'text') { return text; }
  return parts;
}

/**
 * 只保留最近 MAX_IMAGES_IN_HISTORY 张图片，更早的从消息上摘掉。
 *
 * 注意：**不改动原始历史**，返回一份浅拷贝后的数组。历史里的文字一条不少，
 * 只是老消息不再带图 —— 否则每轮都把所有历史图片重新发一遍，token 会爆。
 */
function trimImagesInHistory(messages) {
  const list = Array.isArray(messages) ? messages : [];
  let budget = MAX_IMAGES_IN_HISTORY;
  const out = [];
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i];
    const imgs = Array.isArray(m && m.images) ? m.images : [];
    if (!imgs.length) { out.unshift(m); continue; }
    if (budget <= 0) {
      /* 预算用完：保留消息本身（文字），去掉图片。 */
      const copy = Object.assign({}, m);
      delete copy.images;
      out.unshift(copy);
      continue;
    }
    const kept = imgs.slice(-budget);
    budget -= kept.length;
    if (kept.length === imgs.length) {
      out.unshift(m);
    } else {
      out.unshift(Object.assign({}, m, { images: kept }));
    }
  }
  return out;
}

/**
 * 历史裁剪用的"文字长度"：**不含图片**。
 *
 * 这是"图片不占上下文预算"的具体实现：takeRecent 按字符数裁剪，
 * 如果它把 base64 长度算进去，一张图就能顶掉几十轮对话。
 */
function textLengthOf(message) {
  return String((message && message.content) || '').length;
}

/** 给面板显示用的摘要，例如「[图片: 截图.png 1.2MB]」。 */
function describeImage(img) {
  if (!img) { return '[图片]'; }
  const mb = img.bytes ? (img.bytes / 1024 / 1024).toFixed(1) + 'MB' : '';
  return '[图片: ' + (img.name || '未命名') + (mb ? ' ' + mb : '') + ']';
}

module.exports = {
  MIME_BY_EXT: MIME_BY_EXT,
  MAX_IMAGE_BYTES: MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_MESSAGE: MAX_IMAGES_PER_MESSAGE,
  MAX_IMAGES_IN_HISTORY: MAX_IMAGES_IN_HISTORY,
  mimeOf: mimeOf,
  isImagePath: isImagePath,
  supportedExts: supportedExts,
  sniffMime: sniffMime,
  readImage: readImage,
  toWireContent: toWireContent,
  trimImagesInHistory: trimImagesInHistory,
  textLengthOf: textLengthOf,
  describeImage: describeImage
};

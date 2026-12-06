'use strict';

/*
 * 内网环境判定（v1.19.1）。
 *
 * 为什么需要它：扩展在隔离网里跑时，任何"顺便去公网看一眼"的行为都是
 * 纯负担 —— 启动时的更新检查会白等 8 秒超时、日志里堆报错，用户还以为
 * 扩展挂了。判断出"这台机器在隔离网"之后，这类动作直接跳过。
 *
 * 判据只用"模型服务地址"这一个信号：它指向内网，说明本机大概率没有
 * 公网出口。这是零成本推断（不发任何探测请求），也最贴近实际使用场景 ——
 * 内网部署时 baseUrl 必然是内网地址。
 *
 * 宁可误判成"公网"（照常检查、失败无害），也不要误判成"内网"
 * （用户改过配置却永远不检查）。所以规则从严：只认明确的私有地址段。
 */

const PRIVATE_V4 = [
  /^10\./,                          /* 10.0.0.0/8 */
  /^127\./,                         /* 回环 */
  /^192\.168\./,                    /* 192.168.0.0/16 */
  /^172\.(1[6-9]|2\d|3[01])\./      /* 172.16.0.0/12 */
];

const PRIVATE_SUFFIX = /\.(local|lan|intranet|internal|corp|home)$/;

function isIntranetEndpoint(rawUrl) {
  let host = '';
  try {
    host = String(new URL(String(rawUrl || '')).hostname || '').toLowerCase();
  } catch (e) {
    /* 地址还没填/填得不对：不是"内网"，交给调用方按原逻辑处理。 */
    return false;
  }
  if (!host) { return false; }
  if (host === 'localhost' || host === '::1' || host === '[::1]') { return true; }

  /* IPv6：fc00::/7 私有段（fc 和 fd 开头）。 */
  if (/^f[cd][0-9a-f]{2}:/.test(host) || host.indexOf(':') !== -1) {
    return /^f[cd]/.test(host);
  }

  if (PRIVATE_V4.some(function (re) { return re.test(host); })) { return true; }
  if (PRIVATE_SUFFIX.test(host)) { return true; }
  /* 没有点的短主机名：公网域名必须有点才解析得出来，
   * 像 http://ai-server:8080 这种几乎必然是内网机器名。 */
  if (host.indexOf('.') === -1) { return true; }
  return false;
}

module.exports = { isIntranetEndpoint: isIntranetEndpoint };

// YouTube 下载链接注入（自写脚本）
// 用途：Safari 网页版 YouTube 观看页（watch 页）里，读页面内嵌的 ytInitialPlayerResponse，
// 取出带直接 url 的合并格式（itag 18/22，音画已合在一起），在页面顶部注入普通的下载链接。
// 只注入纯 <a> 链接，不注入 JS、不改页面逻辑；拿不到直接 url 时什么都不做、原样放行。
// 注意（诚实说明）：
// - 原生 YouTube App 里做不到一键下载（模块脚本改不了 App 界面），只能先在 App 里分享到 Safari 再用这个功能。
// - 网页版（WEB 客户端）2025-2026 年起很多视频走 SABR，响应里根本没有直接 url，只能拿到 SABR 端点；
//   只有 signatureCipher（需解签）时也不注入。能下到的只有带直接 url 的低画质合并格式（360p/720p），
//   1080p 以上是分开的视频流+音频流，浏览器下不下来、也合并不了。
// - 直链约 6 小时有效，且绑定取链时的出口 IP；换代理节点会失效，过期要重新打开页面再取。
// - Safari 里点链接是直接播放，要长按链接选「下载链接文件」才是下载；下好的文件在「文件」App，不在相册。

function extractBalancedJson(text, openIndex) {
  // 从 openIndex（一个 "{" 的位置）起，扫描配对的花括号，正确处理字符串与转义，返回 JSON 子串
  var depth = 0;
  var inStr = false;
  var esc = false;
  for (var i = openIndex; i < text.length; i++) {
    var ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === "\\") { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === "{") depth++;
    if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(openIndex, i + 1);
    }
  }
  return null;
}

function escapeAttr(s) {
  return String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

function main() {
  var body = $response.body;
  if (!body || body.indexOf("ytInitialPlayerResponse") === -1) { $done({}); return; }
  try {
    var keyIdx = body.indexOf("ytInitialPlayerResponse");
    var eqIdx = body.indexOf("=", keyIdx);
    if (eqIdx === -1) { $done({}); return; }
    var openIdx = body.indexOf("{", eqIdx);
    if (openIdx === -1) { $done({}); return; }
    var jsonStr = extractBalancedJson(body, openIdx);
    if (!jsonStr) { $done({}); return; }
    var player = JSON.parse(jsonStr);
    var sd = player && player.streamingData;
    if (!sd || !Array.isArray(sd.formats)) { $done({}); return; }
    // 只要带直接 url 的合并格式（音画一体）；只要 video/mp4
    var links = [];
    for (var i = 0; i < sd.formats.length; i++) {
      var f = sd.formats[i];
      if (!f || typeof f.url !== "string" || !f.url) continue;
      if (f.mimeType && f.mimeType.indexOf("video/mp4") === -1) continue;
      var label = f.qualityLabel || (f.itag === 22 ? "720p" : (f.itag === 18 ? "360p" : ("itag " + f.itag)));
      links.push({ itag: f.itag || 0, label: label, url: f.url });
    }
    if (links.length === 0) { $done({}); return; }
    // 画质从高到低，最多 3 条
    links.sort(function (a, b) { return b.itag - a.itag; });
    links = links.slice(0, 3);
    var items = "";
    for (var j = 0; j < links.length; j++) {
      items += '<a href="' + escapeAttr(links[j].url) + '" style="color:#065fd4;margin-right:14px;">下载 ' + escapeAttr(links[j].label) + '</a>';
    }
    var bar = '<div id="yt-dl-bar" style="position:fixed;top:0;left:0;right:0;z-index:99999;background:#fff;border-bottom:1px solid #ddd;padding:10px 12px;font-size:15px;line-height:1.6;">'
      + '<b>YouTube 下载（无水印）</b>：' + items
      + '<span style="color:#666;font-size:13px;">长按链接选「下载链接文件」；链接约 6 小时有效，换节点会失效；仅 360p/720p 合并格式，1080p 以上需合并音画、本模块下不了。</span>'
      + '</div>';
    var out;
    var closeBody = body.lastIndexOf("</body>");
    if (closeBody !== -1) {
      out = body.slice(0, closeBody) + bar + body.slice(closeBody);
    } else {
      out = body + bar;
    }
    $done({ body: out });
  } catch (e) {
    // 任何异常都原样放行，不破坏页面
    $done({});
  }
}

main();

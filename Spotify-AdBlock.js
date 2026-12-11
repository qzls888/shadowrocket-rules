// Spotify 去广告（自写脚本）
// 用途：MITM 解密 spclient 接口后，对首页/搜索/滚动页的 Protobuf 响应做保守过滤，
// 删掉内容里引用已知广告域名的顶层 section；广告接口本身由模块的 URL Rewrite 直接拒绝，
// 本脚本只处理内容接口，不碰播放、登录、配置。
// 只去广告，不解锁会员，不改配置。
// 失败时原样放行（fail-open），绝不因为脚本出错导致 App 打不开。
// 注意（诚实说明）：
// - 首页/搜索/滚动页返回的是 Protobuf 二进制，不是 JSON；iOS 端广告 section 的确切字段号
//   目前没有公开可信的资料（Android 端的数值不能直接套用），所以本脚本不用字段号猜测，
//   只按“内容里是否引用已知广告域名”这一条可验证的信号过滤，并加了两道保险：
//   一次最多删掉总长度 50% 以内、且不超过一半字段，删完至少留 3 个顶层字段，否则一个不删、原样放行。
// - 音频广告（歌间插播）去不掉：它是服务端按账号插进播放队列/音频流的，不是独立的响应段；
//   市面上声称能去音频广告的 MITM 做法实质是改配置冒充 Premium，不在本模块范围。
// - 本脚本的效果需要在真机上验证；如果首页推广还在，说明 iOS 端的结构与假设不同，
//   需要在手机上抓包拿到真实字段号后再调整。

var AD_DOMAIN_MARKERS = [
  "ads.spotify.com",
  "aet.spotify.com",
  "ads-fa.spotify.com",
  "ads-akp.spotify.com",
  "doubleclick.net",
  "googlesyndication.com",
  "googleadservices.com",
  "adservice.google"
];

function strToBytes(s) {
  var b = new Uint8Array(s.length);
  for (var i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 0xff;
  return b;
}

function bytesToStr(b) {
  var s = "";
  for (var i = 0; i < b.length; i++) s += String.fromCharCode(b[i]);
  return s;
}

function readVarint(b, pos) {
  var result = 0;
  var shift = 0;
  var start = pos;
  while (pos < b.length) {
    var byte = b[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos, raw: b.slice(start, pos) };
    shift += 7;
    if (shift > 63) throw new Error("varint too long");
  }
  throw new Error("truncated varint");
}

// 把 Protobuf 二进制解析成顶层字段数组；每项保留原始字节（tag+值），便于原样拼接。
// 解析失败（截断、非法 wire type 等）直接抛错，调用方原样放行。
function parseTopFields(b) {
  var fields = [];
  var pos = 0;
  while (pos < b.length) {
    var fieldStart = pos;
    var tag = readVarint(b, pos);
    pos = tag.next;
    var fieldNo = tag.value >>> 3;
    var wireType = tag.value & 0x07;
    if (fieldNo === 0) throw new Error("field number 0");
    var valueBytes;
    if (wireType === 0) {
      var v = readVarint(b, pos);
      pos = v.next;
      valueBytes = v.raw;
    } else if (wireType === 1) {
      if (pos + 8 > b.length) throw new Error("truncated 64-bit");
      valueBytes = b.slice(pos, pos + 8);
      pos += 8;
    } else if (wireType === 2) {
      var len = readVarint(b, pos);
      pos = len.next;
      if (pos + len.value > b.length) throw new Error("truncated length-delimited");
      valueBytes = b.slice(pos, pos + len.value);
      pos += len.value;
    } else if (wireType === 5) {
      if (pos + 4 > b.length) throw new Error("truncated 32-bit");
      valueBytes = b.slice(pos, pos + 4);
      pos += 4;
    } else {
      throw new Error("unsupported wire type " + wireType);
    }
    fields.push({ fieldNo: fieldNo, wireType: wireType, raw: b.slice(fieldStart, pos), value: valueBytes });
  }
  return fields;
}

function fieldHasAdMarker(field) {
  if (field.wireType !== 2) return false;
  var s = bytesToStr(field.value);
  for (var i = 0; i < AD_DOMAIN_MARKERS.length; i++) {
    if (s.indexOf(AD_DOMAIN_MARKERS[i]) !== -1) return true;
  }
  return false;
}

function main() {
  var url = ($request && $request.url) || "";
  // 只处理内容接口；广告接口由 URL Rewrite 拒绝，其他接口（配置/登录/播放）一律不动
  var isContent = url.indexOf("/casita/") !== -1 || url.indexOf("/browsita/") !== -1 || url.indexOf("/scrollsita/") !== -1;
  if (!isContent) { $done({}); return; }
  var body = $response.body;
  if (!body) { $done({}); return; }
  try {
    var bytes = strToBytes(body);
    var fields = parseTopFields(bytes);
    if (fields.length < 4) { $done({}); return; } // 字段太少，不碰
    var dropIdx = [];
    var dropBytes = 0;
    for (var i = 0; i < fields.length; i++) {
      if (fieldHasAdMarker(fields[i])) {
        dropIdx.push(i);
        dropBytes += fields[i].raw.length;
      }
    }
    if (dropIdx.length === 0) { $done({}); return; }
    // 两道保险：删掉的不能超过总长度 50%，也不能超过一半字段；否则一个不删
    // （防的是“删掉一个包着很多 section 的外层字段”这种误伤；宁可少删，不可错删）
    if (dropBytes > bytes.length * 0.5) { $done({}); return; }
    if (dropIdx.length > fields.length / 2) { $done({}); return; }
    if (fields.length - dropIdx.length < 3) { $done({}); return; }
    var out = [];
    for (var j = 0; j < fields.length; j++) {
      if (dropIdx.indexOf(j) === -1) out.push(fields[j].raw);
    }
    var total = 0;
    for (var k = 0; k < out.length; k++) total += out[k].length;
    var merged = new Uint8Array(total);
    var off = 0;
    for (var m = 0; m < out.length; m++) {
      merged.set(out[m], off);
      off += out[m].length;
    }
    $done({ body: bytesToStr(merged) });
  } catch (e) {
    // 解析或处理异常，原样放行
    $done({});
  }
}

main();

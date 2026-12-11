// YouTube 去广告（自写脚本，v2）
// 用途：MITM 解密 youtubei 接口后，改写 InnerTube 响应，删掉广告排期字段和信息流推广位。
// 只删广告字段，不碰播放地址（streamingData）、视频信息、播放状态。
// 失败时原样放行（fail-open），绝不因为脚本出错导致视频打不开。
//
// 格式说明（2026-12-11 实测 + 公开资料，分清实测与推断）：
// - 实测（本机 curl 发 JSON 请求）：向 youtubei.googleapis.com 发 JSON 请求时，
//   WEB / IOS / ANDROID 三种客户端的 search / player 响应都是 application/json，
//   加 X-GOOG-API-FORMAT-VERSION: 2 请求头也不会变成 Protobuf；
//   用 Content-Type: application/x-protobuf 发 JSON 体会被服务器 400 拒绝。
//   也就是说：服务器按请求体的格式回响应，JSON 请求回 JSON，Protobuf 请求回 Protobuf。
// - 文献（未在用户手机上抓包）：旧的 YouTube Music iOS 抓包记录和 2025 年的
//   youtubei 拦截记录都显示，原生 App 发的是 Content-Type: application/x-protobuf
//   的请求体，所以真机 App 的响应大概率是 Protobuf 二进制，不是 JSON。
//   本脚本因此两条路都处理：JSON 走 JSON 逻辑，Protobuf 走通用 wire 格式过滤。
// - 实测（本机 curl 发 JSON search，query=赚钱，匿名）：ANDROID 客户端的搜索结果里
//   确实有一条赞助商推广（第 1 条，Stay22.com），结构是 elementRenderer →
//   feedAdVideo / feedAdMetadata，adBadge.text = "赞助商广告"，点击地址是
//   googleadservices.com/pagead/aclk，adLoggingData.adSlotLoggingData.slotData.type
//   = "SLOT_TYPE_IN_FEED"。而旧脚本认的 adSlotRenderer / displayAdRenderer /
//   promotedVideoRenderer 在 WEB / IOS / ANDROID 三份搜索响应里出现次数都是 0。
//   所以旧脚本即使在 JSON 路上也会漏掉当前这种信息流推广——这是本次要修的第二点。
// - 推断（未证实）：截图里那条 BrandBee 外链推广（wallet.brandbee.io，
//   底部标“赞助商广告”）没有真机抓包，无法确认它在响应里的确切结构。
//   本脚本认的是它与已实测的 Stay22 推广共有的信号（赞助商广告徽标、
//   googleadservices 点击地址），不是编出来的字段号；如果它的点击地址不走
//   googleadservices、徽标文字不同，仍可能漏掉，见“做不到”一节。
// - 不做的事：不改请求（不把 Protobuf 请求改写成 JSON 请求）。
//   改请求要从 Protobuf 请求体里抠出 query / videoId / browseId / continuation
//   再重建 context，会丢掉登录、visitorData、continuation 等信息，
//   容易把个性化、翻页、播放搞坏，风险大于收益。
// - SABR / 服务器端拼接广告（广告字节直接拼进媒体流）删字段去不掉，这是已知上限。
// - guide / account/get_setting 不在本脚本覆盖内（未核实是否含广告字段）。

var AD_RENDERER_KEYS = [
  "adSlotRenderer", "displayAdRenderer", "promotedVideoRenderer",
  // 2026 年实测的 Element / Litho 式信息流推广（ANDROID JSON search 里出现，正常条目里没有）
  "feedAdVideo", "feedAdMetadata", "adLoggingData",
  "adSlotLoggingData", "adLayoutLoggingData"
];
var PLAYER_AD_FIELDS = ["adPlacements", "playerAds", "adSlots", "adBreakHeartbeatParams"];
// 在 JSON 字符串值里出现即判定为广告点击/广告标记的信号（实测：正常条目里出现 0 次）
var AD_CLICK_MARKERS = ["googleadservices.com", "pagead/aclk"];
// Protobuf 里同样有效的信号：Protobuf 编码不含字段名，只有字段号和值，
// 所以只能认值里出现的字符串。googleadservices 点击地址在实测广告里出现 4 次、
// 正常条目里 0 次，是最强的通用信号；"赞助商广告"是徽标文字，也会出现在值里，
// 但正常视频标题/描述理论上也可能提到它，所以 Protobuf 路上只用点击地址作信号，
// 不用徽标文字，避免误删标题提到赞助商的正常视频。
var PROTO_AD_MARKERS = ["googleadservices.com", "pagead/aclk"];

// ---------- JSON 路 ----------

function containsAdRenderer(obj) {
  if (!obj || typeof obj !== "object") return false;
  var keys = Object.keys(obj);
  for (var i = 0; i < keys.length; i++) {
    if (AD_RENDERER_KEYS.indexOf(keys[i]) !== -1) return true;
    if (containsAdRenderer(obj[keys[i]])) return true;
  }
  return false;
}

function isAdItem(item) {
  if (!item || typeof item !== "object") return false;
  if (item.isAd === true) return true;
  var ep = item.reelWatchEndpoint;
  if (ep && typeof ep === "object" && ep.isAd === true) return true;
  return false;
}

// 子树里任何字符串值含广告点击地址（googleadservices / pagead/aclk）即为广告。
// 实测：正常搜索条目里这类字符串出现 0 次，广告条目里出现 4 次。
function subtreeHasAdClick(obj) {
  if (typeof obj === "string") {
    for (var i = 0; i < AD_CLICK_MARKERS.length; i++) {
      if (obj.indexOf(AD_CLICK_MARKERS[i]) !== -1) return true;
    }
    return false;
  }
  if (Array.isArray(obj)) {
    for (var j = 0; j < obj.length; j++) {
      if (subtreeHasAdClick(obj[j])) return true;
    }
    return false;
  }
  if (obj && typeof obj === "object") {
    var keys = Object.keys(obj);
    for (var k = 0; k < keys.length; k++) {
      if (subtreeHasAdClick(obj[keys[k]])) return true;
    }
  }
  return false;
}

// adBadge.text 是 "赞助商广告" 或含 "Sponsored" 即为广告。
// 注意只认 adBadge 下的 text，不认配置开关名（frameworkUpdates 里有
// "enableWrappedSponsoredBadgeFoldable" 这类含 Sponsored 的开关名，那不是广告）。
function hasSponsoredBadge(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (Array.isArray(obj)) {
    for (var i = 0; i < obj.length; i++) {
      if (hasSponsoredBadge(obj[i])) return true;
    }
    return false;
  }
  var badge = obj.adBadge;
  if (badge && typeof badge === "object" && typeof badge.text === "string") {
    if (badge.text.indexOf("赞助商广告") !== -1 || badge.text.indexOf("Sponsored") !== -1) return true;
  }
  var keys = Object.keys(obj);
  for (var j = 0; j < keys.length; j++) {
    if (keys[j] === "adBadge") continue;
    if (hasSponsoredBadge(obj[keys[j]])) return true;
  }
  return false;
}

// slotData.type = "SLOT_TYPE_IN_FEED" 只在广告位上出现（实测正常条目 0 次）。
function hasInFeedSlot(obj) {
  if (typeof obj === "string") return obj === "SLOT_TYPE_IN_FEED";
  if (Array.isArray(obj)) {
    for (var i = 0; i < obj.length; i++) {
      if (hasInFeedSlot(obj[i])) return true;
    }
    return false;
  }
  if (obj && typeof obj === "object") {
    var keys = Object.keys(obj);
    for (var j = 0; j < keys.length; j++) {
      if (hasInFeedSlot(obj[keys[j]])) return true;
    }
  }
  return false;
}

function isFeedAd(item) {
  return containsAdRenderer(item) || isAdItem(item) ||
    subtreeHasAdClick(item) || hasSponsoredBadge(item) || hasInFeedSlot(item);
}

// 子树里有没有正常视频（compactVideoRenderer / videoRenderer / compactVideoModel）。
// 用途：区分“广告条目”和“包着广告+正常视频的容器”。
// 实测结构：搜索结果是 sectionListRenderer.contents[0].itemSectionRenderer.contents，
// 里面同时有广告条目和正常视频条目；如果只看“子树含广告信号”就删，
// 会把整个 section（一整页结果）都删掉。广告条目本身没有正常视频渲染器
// （它的视频在 feedAdVideo.videoWithContextData.videoData 里，不叫 videoRenderer），
// 所以“含广告信号且不含正常视频”才是可删的广告条目。
function containsNormalVideo(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (Array.isArray(obj)) {
    for (var i = 0; i < obj.length; i++) {
      if (containsNormalVideo(obj[i])) return true;
    }
    return false;
  }
  var keys = Object.keys(obj);
  for (var j = 0; j < keys.length; j++) {
    var k = keys[j];
    if (k === "compactVideoRenderer" || k === "videoRenderer" || k === "compactVideoModel") return true;
    if (containsNormalVideo(obj[k])) return true;
  }
  return false;
}

var JSON_CHANGED = false;

function clean(obj) {
  if (Array.isArray(obj)) {
    var out = [];
    for (var i = 0; i < obj.length; i++) {
      var item = obj[i];
      // 是广告、且里面没有正常视频时才整条删掉；容器（包着正常视频的 section）只递归清理，不整条删
      if (isFeedAd(item) && !containsNormalVideo(item)) { JSON_CHANGED = true; continue; }
      out.push(clean(item));
    }
    return out;
  }
  if (obj && typeof obj === "object") {
    var res = {};
    var keys = Object.keys(obj);
    for (var j = 0; j < keys.length; j++) {
      var k = keys[j];
      if (AD_RENDERER_KEYS.indexOf(k) !== -1) { JSON_CHANGED = true; continue; }
      res[k] = clean(obj[k]);
    }
    return res;
  }
  return obj;
}

function stripPlayerAds(playerObj) {
  if (!playerObj || typeof playerObj !== "object") return;
  for (var i = 0; i < PLAYER_AD_FIELDS.length; i++) {
    var f = PLAYER_AD_FIELDS[i];
    if (Object.prototype.hasOwnProperty.call(playerObj, f)) { delete playerObj[f]; JSON_CHANGED = true; }
  }
}

function handleJson(body) {
  JSON_CHANGED = false;
  var data = JSON.parse(body);
  if (Array.isArray(data)) {
    for (var i = 0; i < data.length; i++) {
      if (data[i] && typeof data[i] === "object" && data[i].playerResponse) {
        stripPlayerAds(data[i].playerResponse);
        data[i].playerResponse = clean(data[i].playerResponse);
      }
    }
    return JSON_CHANGED ? JSON.stringify(data) : null;
  }
  if (data.playerResponse && typeof data.playerResponse === "object") {
    stripPlayerAds(data.playerResponse);
    data.playerResponse = clean(data.playerResponse);
  } else {
    stripPlayerAds(data);
  }
  data = clean(data);
  return JSON_CHANGED ? JSON.stringify(data) : null;
}

// ---------- Protobuf 路（通用 wire 格式，不过滤字段号） ----------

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

function encodeVarint(n) {
  var out = [];
  do {
    var x = n & 0x7f;
    n >>>= 7;
    if (n) x |= 0x80;
    out.push(x);
  } while (n);
  return out;
}

function readVarint(b, pos, end) {
  var result = 0;
  var shift = 0;
  var start = pos;
  while (pos < end) {
    var byte = b[pos++];
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value: result, next: pos, rawLen: pos - start };
    shift += 7;
    if (shift > 35) throw new Error("varint too long");
  }
  throw new Error("truncated varint");
}

function bytesContain(b, marker) {
  var m = [];
  for (var i = 0; i < marker.length; i++) m.push(marker.charCodeAt(i) & 0xff);
  if (m.length === 0 || b.length < m.length) return false;
  for (var s = 0; s <= b.length - m.length; s++) {
    var ok = true;
    for (var j = 0; j < m.length; j++) {
      if (b[s + j] !== m[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

function fieldHasProtoAdMarker(valueBytes) {
  for (var i = 0; i < PROTO_AD_MARKERS.length; i++) {
    if (bytesContain(valueBytes, PROTO_AD_MARKERS[i])) return true;
  }
  return false;
}

// 值是不是可打印文本的判断不再用来决定是否递归：纯 ASCII 内容的 Protobuf
// 子消息控制字符占比只有 5% 左右，和字符串分不开。改用“试解析”：
// 能完整解析成字段表（字段号合理、wire type 合法、恰好消费完）才当作子消息，
// 解析失败就当作不透明字节保留原样。字符串大多在试解析时就失败
// （会出现 wire type 3/4/6/7 或截断），正常字符串里又不含广告标记，
// 即使偶然解析成功也不会删东西（没删东西时保留原始字节，见下）。

// 把一段字节解析成 Protobuf 字段表；解析失败直接抛错，调用方原样放行。
function parseFields(b, start, end) {
  var fields = [];
  var pos = start;
  while (pos < end) {
    var fieldStart = pos;
    var tag = readVarint(b, pos, end);
    pos = tag.next;
    var fieldNo = tag.value >>> 3;
    var wireType = tag.value & 0x07;
    if (fieldNo === 0 || fieldNo > 500) throw new Error("implausible field number " + fieldNo);
    var valueStart = pos;
    var valueEnd;
    if (wireType === 0) {
      var v = readVarint(b, pos, end);
      pos = v.next;
      valueEnd = pos;
    } else if (wireType === 1) {
      if (pos + 8 > end) throw new Error("truncated 64-bit");
      pos += 8;
      valueEnd = pos;
    } else if (wireType === 2) {
      var len = readVarint(b, pos, end);
      pos = len.next;
      if (pos + len.value > end) throw new Error("truncated length-delimited");
      valueStart = pos;
      pos += len.value;
      valueEnd = pos;
    } else if (wireType === 5) {
      if (pos + 4 > end) throw new Error("truncated 32-bit");
      pos += 4;
      valueEnd = pos;
    } else {
      throw new Error("unsupported wire type " + wireType);
    }
    fields.push({
      fieldNo: fieldNo, wireType: wireType,
      rawStart: fieldStart, rawEnd: pos,
      valueStart: valueStart, valueEnd: valueEnd,
      value: b.slice(valueStart, valueEnd)
    });
  }
  if (pos !== end) throw new Error("parse did not consume exactly");
  return fields;
}

// 递归处理一条消息：删掉重复字段组里含广告标记的元素；返回新字节 + 删掉的字节数。
// 安全规则：
// - 只删“重复出现（>=2 次）的 length-delimited 字段”里的元素（列表项），单个字段不删，
//   避免把包着很多内容的单个外层字段整个删掉；
// - 每组最多删一半元素，超了整组一个不删；
// - 没删东西的子消息一律保留原始字节，不重新编码，避免把字符串误当成子消息解析后改坏；
// - 任何解析失败都抛错，由调用方原样放行。
function processProtoMessage(b, start, end, depth) {
  if (depth > 20) throw new Error("too deep");
  var fields = parseFields(b, start, end);
  var droppedBytes = 0;
  var changed = false;
  // 先递归处理每个 length-delimited 子消息（试解析，失败就当不透明字节）
  var newValues = [];
  for (var i = 0; i < fields.length; i++) {
    var f = fields[i];
    newValues.push(null);
    if (f.wireType === 2 && f.value.length >= 2) {
      try {
        var sub = processProtoMessage(b, f.valueStart, f.valueEnd, depth + 1);
        if (sub.changed) {
          newValues[i] = sub.bytes;
          droppedBytes += sub.droppedBytes;
          changed = true;
        }
      } catch (e) {
        // 子消息解析失败：当作不透明字节，保留原样，不影响上层
      }
    }
  }
  // 再按重复字段组删广告元素
  var groups = {};
  for (var j = 0; j < fields.length; j++) {
    if (fields[j].wireType !== 2) continue;
    var key = String(fields[j].fieldNo);
    if (!groups[key]) groups[key] = [];
    groups[key].push(j);
  }
  var dropIdx = {};
  var groupKeys = Object.keys(groups);
  for (var g = 0; g < groupKeys.length; g++) {
    var idxs = groups[groupKeys[g]];
    if (idxs.length < 2) continue;
    var toDrop = [];
    for (var k = 0; k < idxs.length; k++) {
      var fi = idxs[k];
      var val = newValues[fi] !== null ? newValues[fi] : fields[fi].value;
      if (fieldHasProtoAdMarker(val)) toDrop.push(fi);
    }
    if (toDrop.length === 0) continue;
    if (toDrop.length > idxs.length / 2) continue; // 一组里广告占一半以上，不删，防误伤
    for (var m = 0; m < toDrop.length; m++) dropIdx[toDrop[m]] = true;
  }
  if (Object.keys(dropIdx).length === 0 && !changed) {
    return { bytes: b.slice(start, end), droppedBytes: droppedBytes, changed: false };
  }
  // 重新编码：删掉的字段跳过，改过的子消息用新值，其余保留原始字节
  var parts = [];
  var totalLen = 0;
  for (var n = 0; n < fields.length; n++) {
    if (dropIdx[n]) {
      droppedBytes += fields[n].rawEnd - fields[n].rawStart;
      changed = true;
      continue;
    }
    if (newValues[n] !== null) {
      var tagBytes = encodeVarint((fields[n].fieldNo << 3) | 2);
      var lenBytes = encodeVarint(newValues[n].length);
      var partLen = tagBytes.length + lenBytes.length + newValues[n].length;
      var part = new Uint8Array(partLen);
      var off = 0;
      for (var a = 0; a < tagBytes.length; a++) part[off++] = tagBytes[a];
      for (var c = 0; c < lenBytes.length; c++) part[off++] = lenBytes[c];
      part.set(newValues[n], off);
      parts.push(part);
      totalLen += partLen;
    } else {
      parts.push(b.slice(fields[n].rawStart, fields[n].rawEnd));
      totalLen += fields[n].rawEnd - fields[n].rawStart;
    }
  }
  var out = new Uint8Array(totalLen);
  var o = 0;
  for (var p = 0; p < parts.length; p++) {
    out.set(parts[p], o);
    o += parts[p].length;
  }
  return { bytes: out, droppedBytes: droppedBytes, changed: true };
}

function handleProto(body) {
  // 响应体过大时不处理，避免脚本超时把播放搞坏；原样放行
  if (body.length > 5000000) return null;
  var bytes = strToBytes(body);
  var res = processProtoMessage(bytes, 0, bytes.length, 0);
  if (!res.changed || res.droppedBytes === 0) return null;
  // 注意：这里不设“删掉字节占比”全局上限。广告条目系统性地比正常条目大
  // （它同时带视频、徽标、点击地址、日志数据），实测 ANDROID 搜索里广告条目
  // 约 374KB、正常条目约 14KB，字节占比不是可靠的安全信号；
  // 安全靠另外两条：只删重复列表里的元素、每组最多删一半。
  return bytesToStr(res.bytes);
}

function main() {
  var body = $response.body;
  if (!body) { $done({}); return; }
  try {
    var out = handleJson(body);
    if (out !== null) { $done({ body: out }); return; }
    // JSON 解析成功、但一个广告字段都没删到：原样放行，不重新序列化
    // （避免无谓改写响应体），也不再走 Protobuf 路（它本来就是 JSON）
    $done({});
    return;
  } catch (e) {
    // 不是 JSON，往下走 Protobuf 路
  }
  try {
    var protoOut = handleProto(body);
    if (protoOut !== null) {
      $done({ body: protoOut });
      return;
    }
  } catch (e) {
    // Protobuf 解析失败，原样放行
  }
  $done({});
}

main();

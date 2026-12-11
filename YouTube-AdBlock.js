// YouTube 去广告（自写脚本，v3）
// 用途：MITM 解密 youtubei 接口后，改写 InnerTube 响应，删掉广告排期字段和信息流推广位，
// 并打开画中画 / 后台播放开关。
// 只改广告字段和播放能力开关，不碰播放地址（streamingData）、视频信息、播放状态。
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
// - v3 实测（本机 curl，2026-12-11）：guide（WEB 匿名）里确实有推广项——
//   一条 guideEntryRenderer，标题就是 "YouTube Premium"，以及一个
//   guideSigninPromoRenderer（登录推广，文案“登录即可给视频点赞……”）。
//   account/get_setting（WEB 匿名）只有标题“设置”，没有任何设置项，
//   因为没登录；登录后的设置里有没有会员推销项无法匿名验证，v3 对
//   account 只做通用清理 + 同样的推广渲染器删除，是尽力而为。
// - v3 实测（真实 IOS player JSON，status OK，2026-12-11 保存的样本）：
//   playabilityStatus 里没有 backgroundPlayer / miniPlayer（Protobuf 式名字），
//   只有 "miniplayer": {"miniplayerRenderer": {"playbackMode": "PLAYBACK_MODE_ALLOW",
//   "enableStashedPlayback": false}}。所以 JSON 路的画中画要同时认三种写法：
//   miniPlayer.miniPlayerRender（Protobuf 式 JSON 名）、旧名 pipAbility.piplayer、
//   以及实测到的 miniplayer.miniplayerRenderer；后台播放则在 status 为 OK 时
//   新建 backgroundPlayer.backgroundPlayerRender.active = true。
//   这三处都是“存在才改 / 不存在就补后台那一项”，改不坏播放；
//   但真机上是否生效仍需装上后验证（App 内“设置 → 后台播放 / 画中画”
//   也要另行打开，脚本只改服务器返回的开关）。
// - v3 的 Protobuf 画中画/后台字段号来自公开的 Protobuf 字段表：
//   PlayabilityStatus 字段 21 = miniPlayer、字段 11 = backgroundPlayer；
//   MiniPlayer 字段 151635310 = miniPlayerRender；
//   BackgroundPlayer 字段 64657230 = backgroundPlayerRender；
//   渲染器字段 1 = active（bool）。这些是 YouTube 协议本身的字段号，
//   不是从任何第三方脚本里抄的代码；真机 Protobuf 里是否就是这组字段号
//   没有抓包验证，所以 Protobuf 路只在 player / get_watch 请求上做，
//   且任何一步解析失败都原样放行。

var AD_RENDERER_KEYS = [
  "adSlotRenderer", "displayAdRenderer", "promotedVideoRenderer",
  // 2026 年实测的 Element / Litho 式信息流推广（ANDROID JSON search 里出现，正常条目里没有）
  "feedAdVideo", "feedAdMetadata", "adLoggingData",
  "adSlotLoggingData", "adLayoutLoggingData"
];
var PLAYER_AD_FIELDS = ["adPlacements", "playerAds", "adSlots", "adBreakHeartbeatParams"];
// v3：guide / account 里的推广渲染器（实测 guide 里出现 guideSigninPromoRenderer；
// premiumPromoRenderer / upsellRenderer 是同类会员推销渲染器，按名删除，
// 只在 guide / account 这类“配置页”语境下由 clean() 处理——
// 它们出现在列表项里时整条删，出现在对象属性里时只删该属性，不动其他设置项）
var PROMO_RENDERER_KEYS = ["guideSigninPromoRenderer", "premiumPromoRenderer", "upsellRenderer"];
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

// 列表项是不是 guide / account 里的推广项：
// - 本身就是一个推广渲染器（guideSigninPromoRenderer 等）；
// - 或是一条 guide 入口，标题就是 "YouTube Premium"（实测 guide 里的会员推销入口）。
// 注意：YouTube TV / YouTube Music / YouTube Kids 这些产品入口标题不是 Premium，
// 不会误删；正常设置项也没有这些渲染器键，不会误删。
function isPromoItem(item) {
  if (!item || typeof item !== "object") return false;
  var keys = Object.keys(item);
  for (var i = 0; i < keys.length; i++) {
    if (PROMO_RENDERER_KEYS.indexOf(keys[i]) !== -1) return true;
  }
  var ge = item.guideEntryRenderer;
  if (ge && typeof ge === "object") {
    var ft = ge.formattedTitle;
    if (ft && typeof ft === "object" && ft.simpleText === "YouTube Premium") return true;
  }
  return false;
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
      // 推广项（guide 里的登录推广、Premium 入口等）整条删掉
      if (isPromoItem(item)) { JSON_CHANGED = true; continue; }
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
      // 推广渲染器作为对象属性出现时只删该属性（不删整条设置）
      if (PROMO_RENDERER_KEYS.indexOf(k) !== -1) { JSON_CHANGED = true; continue; }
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
  // 广告追踪字段：播放统计里的 pagead 转化回传，有就删，没有也不报错
  if (playerObj.playbackTracking && typeof playerObj.playbackTracking === "object" &&
      Object.prototype.hasOwnProperty.call(playerObj.playbackTracking, "pageadViewthroughconversion")) {
    delete playerObj.playbackTracking.pageadViewthroughconversion;
    JSON_CHANGED = true;
  }
}

// v3：打开画中画 + 后台播放开关（只改开关，不碰播放地址和播放状态）。
// 只在 playabilityStatus.status 为 "OK" 时做；UNPLAYABLE / LOGIN_REQUIRED 等
// 状态下不动，避免给一个播不了的视频伪造播放能力。
// 三种画中画写法都认：miniPlayer.miniPlayerRender（Protobuf 式 JSON 名）、
// 旧名 pipAbility.piplayer、实测到的 miniplayer.miniplayerRenderer；
// 后台播放认 backgroundPlayer.backgroundPlayerRender（旧名 backgroundAbility），
// 不存在时新建一个（active = true）。改完记 JSON_CHANGED，让调用方重新序列化。
function enablePlayAbility(resp) {
  if (!resp || typeof resp !== "object") return;
  var ps = resp.playabilityStatus;
  if (!ps || typeof ps !== "object") return;
  if (ps.status && ps.status !== "OK") return;
  var changed = false;
  var pipRenders = [];
  if (ps.miniPlayer && typeof ps.miniPlayer === "object" && ps.miniPlayer.miniPlayerRender) pipRenders.push(ps.miniPlayer.miniPlayerRender);
  if (ps.pipAbility && typeof ps.pipAbility === "object" && ps.pipAbility.piplayer) pipRenders.push(ps.pipAbility.piplayer);
  if (ps.miniplayer && typeof ps.miniplayer === "object" && ps.miniplayer.miniplayerRenderer) pipRenders.push(ps.miniplayer.miniplayerRenderer);
  for (var i = 0; i < pipRenders.length; i++) {
    var r = pipRenders[i];
    if (r && typeof r === "object" && r.active !== true) { r.active = true; changed = true; }
  }
  var bg = ps.backgroundPlayer || ps.backgroundAbility;
  if (bg && typeof bg === "object") {
    var bgr = bg.backgroundPlayerRender || bg.backgroundPlayer;
    if (bgr && typeof bgr === "object") {
      if (bgr.active !== true) { bgr.active = true; changed = true; }
    } else {
      bg.backgroundPlayerRender = { active: true };
      changed = true;
    }
  } else {
    ps.backgroundPlayer = { backgroundPlayerRender: { active: true } };
    changed = true;
  }
  if (changed) JSON_CHANGED = true;
}

function handleJson(body) {
  JSON_CHANGED = false;
  var data = JSON.parse(body);
  if (Array.isArray(data)) {
    for (var i = 0; i < data.length; i++) {
      if (data[i] && typeof data[i] === "object" && data[i].playerResponse) {
        stripPlayerAds(data[i].playerResponse);
        enablePlayAbility(data[i].playerResponse);
        data[i].playerResponse = clean(data[i].playerResponse);
      }
    }
    return JSON_CHANGED ? JSON.stringify(data) : null;
  }
  if (data.playerResponse && typeof data.playerResponse === "object") {
    stripPlayerAds(data.playerResponse);
    enablePlayAbility(data.playerResponse);
    data.playerResponse = clean(data.playerResponse);
  } else {
    stripPlayerAds(data);
    enablePlayAbility(data);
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
// maxFieldNo：字段号上限。通用广告过滤用 500（真实 YouTube 响应里顶层
// 字段号都很小，超大字段号基本是字符串被误解析）；画中画/后台补丁用
// 536870911，因为 MiniPlayer / BackgroundPlayer 的渲染器字段号本身就很大
// （151635310 / 64657230），那是协议规定的字段号，不是异常值。
function parseFields(b, start, end, maxFieldNo) {
  if (maxFieldNo === undefined) maxFieldNo = 500;
  var fields = [];
  var pos = start;
  while (pos < end) {
    var fieldStart = pos;
    var tag = readVarint(b, pos, end);
    pos = tag.next;
    var fieldNo = tag.value >>> 3;
    var wireType = tag.value & 0x07;
    if (fieldNo === 0 || fieldNo > maxFieldNo) throw new Error("implausible field number " + fieldNo);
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

// ---------- Protobuf 路：画中画 / 后台播放（v3，仅 player / get_watch） ----------
// 字段号见文件头注释（公开的 Protobuf 字段表）。
// 做法：只在 player / get_watch 请求上做（字段号是按 player 消息类型定义的，
// 用在 search / browse 消息上会改错字段，所以必须按 URL 区分；
// main() 里用 isPlayerUrl 判断，URL 拿不到时不做）。
// 任何一步解析失败都返回 null，调用方原样放行。

function encodeFieldBytes(fieldNo, wireType, valueBytes) {
  var tag = encodeVarint((fieldNo << 3) | wireType);
  if (wireType === 2) {
    var len = encodeVarint(valueBytes.length);
    var out = new Uint8Array(tag.length + len.length + valueBytes.length);
    out.set(tag, 0);
    out.set(len, tag.length);
    out.set(valueBytes, tag.length + len.length);
    return out;
  }
  var out0 = new Uint8Array(tag.length + valueBytes.length);
  out0.set(tag, 0);
  out0.set(valueBytes, tag.length);
  return out0;
}

function concatBytes(a, b) {
  var o = new Uint8Array(a.length + b.length);
  o.set(a, 0);
  o.set(b, a.length);
  return o;
}

// 按字段表重建一条消息：replacements[index] 是新值字节（wire2 是子消息字节，
// wire0 是 varint 字节），没给的字段保留原始字节。解析失败抛错。
function rebuildMessage(b, fields, replacements) {
  var parts = [];
  var total = 0;
  for (var i = 0; i < fields.length; i++) {
    var part;
    if (replacements && replacements[i] !== undefined && replacements[i] !== null) {
      part = encodeFieldBytes(fields[i].fieldNo, fields[i].wireType, replacements[i]);
    } else {
      part = b.slice(fields[i].rawStart, fields[i].rawEnd);
    }
    parts.push(part);
    total += part.length;
  }
  var out = new Uint8Array(total);
  var o = 0;
  for (var p = 0; p < parts.length; p++) {
    out.set(parts[p], o);
    o += parts[p].length;
  }
  return out;
}

// 把一条消息里的指定 varint 字段设为 value；字段不存在就追加。解析失败抛错。
function setVarintField(bytes, fieldNo, value) {
  var fields = parseFields(bytes, 0, bytes.length, 536870911);
  for (var i = 0; i < fields.length; i++) {
    if (fields[i].fieldNo === fieldNo && fields[i].wireType === 0) {
      var rep = {};
      rep[i] = new Uint8Array(encodeVarint(value));
      return rebuildMessage(bytes, fields, rep);
    }
  }
  return concatBytes(bytes, encodeFieldBytes(fieldNo, 0, new Uint8Array(encodeVarint(value))));
}

// 补丁一个“能力”子消息（MiniPlayer / BackgroundPlayer）：
// 在其中找 render 字段，把 render 里的字段 1（active）设为 1；
// render 字段不存在就新建一个 {field1: 1} 的子消息追加进去。
// 子消息解析失败返回 null。
function patchRender(abilityBytes, renderFieldNo) {
  var fields;
  try {
    fields = parseFields(abilityBytes, 0, abilityBytes.length, 536870911);
  } catch (e) {
    return null;
  }
  for (var i = 0; i < fields.length; i++) {
    if (fields[i].fieldNo === renderFieldNo && fields[i].wireType === 2) {
      var patched;
      try {
        patched = setVarintField(fields[i].value, 1, 1);
      } catch (e) {
        return null;
      }
      var rep = {};
      rep[i] = patched;
      return rebuildMessage(abilityBytes, fields, rep);
    }
  }
  var render = setVarintField(new Uint8Array(0), 1, 1);
  return concatBytes(abilityBytes, encodeFieldBytes(renderFieldNo, 2, render));
}

// 补丁顶层消息里的一个能力字段：找到就按 patchRender 改；
// 找不到时，createIfMissing 为 true 才新建整个能力字段（后台播放），
// 为 false 时返回 null（画中画：不存在就不补，避免凭空造一个结构）。
// 解析失败抛错，由调用方原样放行。
function patchAbility(bytes, abilityFieldNo, renderFieldNo, createIfMissing) {
  var fields = parseFields(bytes, 0, bytes.length, 536870911);
  for (var i = 0; i < fields.length; i++) {
    if (fields[i].fieldNo === abilityFieldNo && fields[i].wireType === 2) {
      var patchedAbility = patchRender(fields[i].value, renderFieldNo);
      if (patchedAbility === null) return null;
      var rep = {};
      rep[i] = patchedAbility;
      return rebuildMessage(bytes, fields, rep);
    }
  }
  if (!createIfMissing) return null;
  var render = setVarintField(new Uint8Array(0), 1, 1);
  var abilityMsg = encodeFieldBytes(renderFieldNo, 2, render);
  return concatBytes(bytes, encodeFieldBytes(abilityFieldNo, 2, abilityMsg));
}

function patchProtoPlayAbility(bytes) {
  var out = bytes;
  var changed = false;
  try {
    var pip = patchAbility(out, 21, 151635310, false);
    if (pip !== null) { out = pip; changed = true; }
  } catch (e) {
    return null;
  }
  try {
    var bg = patchAbility(out, 11, 64657230, true);
    if (bg !== null) { out = bg; changed = true; }
  } catch (e) {
    return null;
  }
  return changed ? out : null;
}

function isPlayerUrl(url) {
  return typeof url === "string" &&
    (url.indexOf("/youtubei/v1/player") !== -1 || url.indexOf("/youtubei/v1/get_watch") !== -1);
}

function requestUrl() {
  try {
    return ($request && $request.url) || "";
  } catch (e) {
    return "";
  }
}

function main() {
  var body = $response.body;
  if (!body) { $done({}); return; }
  try {
    var out = handleJson(body);
    if (out !== null) { $done({ body: out }); return; }
    // JSON 解析成功、但一个广告字段都没删到、画中画开关也没改到：
    // 原样放行，不重新序列化（避免无谓改写响应体），
    // 也不再走 Protobuf 路（它本来就是 JSON）
    $done({});
    return;
  } catch (e) {
    // 不是 JSON，往下走 Protobuf 路
  }
  // Protobuf 路：先做通用广告过滤，再（只对 player / get_watch）做画中画/后台补丁。
  // 两步都 fail-open：解析失败就保留当时的字节，原样放行。
  var curBytes = null;
  try {
    var protoOut = handleProto(body);
    curBytes = protoOut !== null ? strToBytes(protoOut) : strToBytes(body);
  } catch (e) {
    curBytes = strToBytes(body);
  }
  var patched = null;
  if (isPlayerUrl(requestUrl())) {
    try {
      patched = patchProtoPlayAbility(curBytes);
    } catch (e) {
      patched = null;
    }
  }
  if (patched !== null) {
    $done({ body: bytesToStr(patched) });
    return;
  }
  try {
    // 只要广告过滤改过字节，就返回过滤后的结果；否则原样放行
    if (curBytes.length !== strToBytes(body).length) {
      $done({ body: bytesToStr(curBytes) });
      return;
    }
  } catch (e) {
    // 比较失败就原样放行
  }
  $done({});
}

main();

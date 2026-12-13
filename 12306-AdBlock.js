// DS 12306 开屏广告拦截脚本
// 机制：拦截 ad.12306.cn 广告列表请求，返回无效素材 + 立即跳过，App 无广告可播直接进首页。
// 由 D·S 编写维护，接口定位参考社区公开方案。
(function () {
  var body = '';
  try { body = $request.body || ''; } catch (e) {}
  var placementNo = '';
  try { placementNo = JSON.parse(body).placementNo || ''; } catch (e) {}
  if (!placementNo) {
    var m = body.match(/placementNo["'=:\s]+([A-Za-z0-9]+)/);
    if (m) placementNo = m[1];
  }
  var payload;
  if (placementNo === 'G0054') {
    payload = { code: '00', materialsList: [{}] };
  } else {
    // 开屏位 0007 及其余广告位统一返回无效素材，避免无广告响应触发品牌兜底页停留
    payload = {
      code: '00',
      materialsList: [{ billMaterialsId: '255', filePath: 'h', creativeType: 1 }],
      advertParam: { skipTime: 1 }
    };
  }
  $done({ response: { body: JSON.stringify(payload) } });
})();

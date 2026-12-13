// DS 12306 开屏广告拦截脚本
// 机制：拦截 ad.12306.cn 广告列表请求，按广告位返回空素材，App 无广告可播直接进首页。
// 由 D·S 编写维护，接口定位参考社区公开方案。
(function () {
  var placementNo = '';
  try {
    placementNo = JSON.parse($request.body || '{}').placementNo || '';
  } catch (e) {}
  var payload;
  if (placementNo === '0007') {
    // 开屏位：返回无效素材 + 1 秒跳过，避免 App 等待超时
    payload = {
      code: '00',
      materialsList: [{ billMaterialsId: '0', filePath: 'ds-no-ad', creativeType: 1 }],
      advertParam: { skipTime: 1 }
    };
  } else if (placementNo === 'G0054') {
    payload = { code: '00', materialsList: [{}] };
  } else {
    payload = { code: '00', message: '无广告返回', materialsList: [] };
  }
  $done({
    response: {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }
  });
})();

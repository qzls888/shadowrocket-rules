/*
 * Reddit 去广告（自制，只去广告）
 * 作者：D·S
 * 适用：Reddit App（iOS）+ 网页版，Shadowrocket / Surge / Loon 的 http-response 脚本
 *
 * 原理：MITM 解开 Reddit 的 feed 接口返回的 JSON，只删明确带广告标记的节点，
 * 其余原样返回。失败、解析出错、没认出广告时，一律原样放行，绝不破坏正常帖子。
 *
 * 只去广告，不解锁会员、不改 NSFW、不伪装 Premium / 员工。
 *
 * 只认下面这几个明确的广告标记，不猜别的字段：
 *   GraphQL（gql-fed.reddit.com，App 主力接口）：
 *     - node.__typename === 'AdPost'
 *     - node.adPayload 存在
 *     - node.cells 里有 __typename === 'AdPost' 的 cell
 *   列表 API（oauth.reddit.com / www.reddit.com/*.json）：
 *     - child.data.promoted === true
 *     - child.data.is_sponsored === true
 *   请求体 operationName 里带 Ads 的 GraphQL 操作：直接返回空对象。
 */

var AD_TYPENAMES = ['AdPost'];

function isAdTypename(t) {
  return AD_TYPENAMES.indexOf(t) !== -1;
}

function isAdNode(node) {
  if (!node || typeof node !== 'object') return false;
  if (isAdTypename(node.__typename)) return true;
  if (node.adPayload) return true;
  if (Array.isArray(node.cells)) {
    for (var i = 0; i < node.cells.length; i++) {
      var cell = node.cells[i];
      if (cell && isAdTypename(cell.__typename)) return true;
    }
  }
  return false;
}

function isAdChild(child) {
  var d = child && child.data ? child.data : child;
  if (!d || typeof d !== 'object') return false;
  return d.promoted === true || d.is_sponsored === true;
}

function walk(value) {
  var key, i;
  if (Array.isArray(value)) {
    for (i = 0; i < value.length; i++) walk(value[i]);
    return;
  }
  if (!value || typeof value !== 'object') return;

  // 列表 API：data.children
  if (Array.isArray(value.children)) {
    value.children = value.children.filter(function (c) {
      return !isAdChild(c);
    });
  }

  // GraphQL：*.edges[].node
  if (Array.isArray(value.edges)) {
    value.edges = value.edges.filter(function (e) {
      var node = e && e.node ? e.node : e;
      return !isAdNode(node);
    });
  }

  for (key in value) {
    if (Object.prototype.hasOwnProperty.call(value, key)) walk(value[key]);
  }
}

try {
  // 广告专属 GraphQL 操作：直接掐掉，不走后面的解析
  var reqBody = '';
  try {
    reqBody = ($request && $request.body) ? $request.body : '';
  } catch (e1) {
    reqBody = '';
  }
  if (reqBody && /"operationName"\s*:\s*"[^"]*Ads/i.test(reqBody)) {
    $done({ body: '{}' });
  } else {
    var raw = $response && $response.body ? $response.body : '';
    if (!raw) {
      $done({});
    } else {
      var body = JSON.parse(raw);
      walk(body);
      $done({ body: JSON.stringify(body) });
    }
  }
} catch (e) {
  console.log('[Reddit-AdBlock] 解析失败，原样放行: ' + e);
  $done({});
}

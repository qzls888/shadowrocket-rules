#!/usr/bin/env python3
"""DS 去广告规则集生成器 v2（我们自己的系统，2026-12-10 精简版）
用法：python3 build_ds_adblock.py
产出：output/DS-AdBlock.list（小火箭 RULE-SET）
      output/clash/ds-reject.txt（Clash rule-provider，classical）
      output/DS-AdBlock-README.md（来源、数量、更新说明）

原料（只当原料，不直接用原文件）：
  AdGuard DNS filter、AdRules DNS（Cats-Team）、AWAvenue、
  HaGeZi Multi Pro、EasyList China、anti-AD（Surge 版）、blackmatrix7
v2 精简规则（相对 v1 的 484,673 条）：
  1. 只取裸域名，丢掉 URL 片段、JS 文件名、通配符等非域名条目
  2. 去重、排序
  3. 误拦保护：主站域名和主 API 域名绝不拦（见 ALLOWLIST / PROTECTED，
     2026-12-10 已补齐国内大站：腾讯、百度、阿里、京东等）
  4. 至少 2 家源都认才留：单家源才有的一次性、随机长尾域名全部去掉
     （实测：7 家并集 484,606 条 -> 至少 2 家 241,440 条）
  5. 强制加入我们自己核对过的广告域名（OWN_AD_DOMAINS），不受第 4 条限制
  6. 无损去重：父后缀已在表里，子域名删掉；关键词已覆盖的域名删掉
  7. 父域合并：同一父域下 >=10 个子域名，且父域不是公共后缀/共享
     基础设施/主站 apex，合并为父域一条；绝不合并到裸主域名
     （2026-12-10 战地无疆事件：合并到 qq.com 拦掉了 QQ 登录和游戏服）
  9. 生成后自检：主站 / 主 API 一旦出现在结果里就报错退出，绝不静默出坏文件
  8. 删掉过宽关键词（wixsite.com、pancakeswap、Facebook 申诉页等）
     和私有 IP 段（0.0.0.0/24、10.72.25.0/24 等）
"""
import re, urllib.request, datetime, pathlib, sys
from collections import Counter, defaultdict

SOURCES = {
    "AdGuardDNS": "https://adguardteam.github.io/AdGuardSDNSFilter/Filters/filter.txt",
    "AdRulesDNS": "https://adguardteam.github.io/HostlistsRegistry/assets/filter_29.txt",
    "AWAvenue": "https://raw.githubusercontent.com/TG-Twilight/AWAvenue-Ads-Rule/main/AWAvenue-Ads-Rule.txt",
    "HaGeZiPro": "https://raw.githubusercontent.com/hagezi/dns-blocklists/main/adblock/pro.txt",
    "EasyListChina": "https://easylist-downloads.adblockplus.org/easylistchina.txt",
    "anti-AD": "https://raw.githubusercontent.com/privacy-protection-tools/anti-AD/master/anti-ad-surge.txt",
    # blackmatrix7 只当 7 个原料之一，不再是唯一上游；用它补齐关键词 / IP 段 / URL 正则类规则
    "blackmatrix7_Advertising": "https://cdn.jsdelivr.net/gh/blackmatrix7/ios_rule_script@master/rule/Shadowrocket/Advertising/Advertising.list",
    "blackmatrix7_Advertising_Domain": "https://cdn.jsdelivr.net/gh/blackmatrix7/ios_rule_script@master/rule/Shadowrocket/Advertising/Advertising_Domain.list",
}

MIN_SOURCES = 2
COLLAPSE_MIN = 10

# 绝不拦的主站域名（apex）。注意：只拦精确匹配，不拦它的广告子域名，
# 比如 ads.spotify.com 照样拦，spotify.com 本身绝不拦。
# 2026-12-10 战地无疆事件教训：v2 的父域合并把 qq.com、百度、淘宝、京东等
# 国内大站整个主域名都拦了（登录、游戏服、主站全断），因为白名单里只有
# 国外那 11 组服务，没有国内大站。这次把国内大站全部补进白名单，
# 再加结构性保护：父域合并绝不合并到裸主域名（见 collapse_parents）。
ALLOWLIST = {
    "crypto.com", "github.com", "gitlab.com", "google.com", "apple.com",
    "microsoft.com", "spotify.com", "reddit.com", "youtube.com",
    "instagram.com", "facebook.com", "whatsapp.com", "telegram.org",
    "twitter.com", "x.com", "linkedin.com", "discord.com", "pinterest.com",
    "snapchat.com", "threads.net", "line.me", "kakaocorp.com",
    "tiktok.com", "netflix.com", "disneyplus.com", "hulu.com",
    "twitch.tv", "tidal.com", "primevideo.com", "paramountplus.com",
    "max.com", "openai.com", "claude.ai", "anthropic.com",
    # 国内大站（2026-12-10 补）：腾讯系、百度、阿里、京东、微博、知乎、
    # B站、抖音、快手、小红书、网易、搜狐、凤凰、优酷、爱奇艺、喜马拉雅、
    # 酷狗、酷我、CSDN、360、小米、华为、美团、滴滴、携程、12306、亚马逊等
    "qq.com", "tencent.com", "weixin.com", "wechat.com",
    "gtimg.com", "gtimg.cn", "qpic.cn", "tenpay.com",
    "baidu.com", "sogou.com", "alipay.com", "taobao.com", "tmall.com",
    "jd.com", "pinduoduo.com", "meituan.com", "ele.me", "didi.com",
    "weibo.com", "weibo.cn", "zhihu.com", "bilibili.com", "douyin.com",
    "kuaishou.com", "xiaohongshu.com", "163.com", "126.com",
    "sina.com", "sina.com.cn", "sohu.com", "ifeng.com",
    "youku.com", "iqiyi.com", "mgtv.com", "ximalaya.com",
    "kugou.com", "kuwo.cn", "csdn.net", "360.cn",
    "xiaomi.com", "mi.com", "huawei.com", "oppo.com", "vivo.com",
    "ctrip.com", "12306.cn", "amazon.com", "ebay.com", "paypal.com",
    "steam.com", "steampowered.com",
}
# 绝不拦的主 API / 服务域名（精确匹配）
PROTECTED = {
    "api.spotify.com", "spclient.wg.spotify.com", "gql-fed.reddit.com",
    "oauth.reddit.com", "www.reddit.com", "youtubei.googleapis.com",
    "googlevideo.com", "api.tiktok.com", "api16-normal.tiktokv.com",
    "graph.instagram.com", "graph.facebook.com", "api.twitter.com",
    "api.x.com", "api.linkedin.com", "discord.com",
    # 2026-12-10 用户决定取消 .cc.cd 整后缀拦截：自家博客 yyds556.cc.cd
    # 与管理台 yyds555.cc.cd 都用这个后缀，整后缀拦会误拦自家域名
    "cc.cd",
    # 腾讯游戏登录关键域名（2026-12-10 战地无疆事件）：QQ / 微信登录、
    # 游戏服都在 qq.com 下面，精确保护这几个，广告子域照样可拦
    "login.qq.com", "graph.qq.com", "wx.qq.com", "weixin.qq.com",
    "mp.weixin.qq.com", "api.weixin.qq.com", "open.qq.com",
}

# 我们自己核对过的广告域名（2026-12-10，逐条在至少 2 个源或公开记录里核实过）
OWN_AD_DOMAINS = [
    # Spotify 18 条
    "ads.spotify.com", "ads-fa.spotify.com", "ads-akp.spotify.com",
    "ads-us.spotify.com", "ads-uk.spotify.com", "ads-br.spotify.com",
    "ads-ca.spotify.com", "ads-jp.spotify.com", "ads-pt.spotify.com",
    "adeventtracker.spotify.com", "adgen.spotify.com", "adlab.spotify.com",
    "adstudio.spotify.com", "analytics.spotify.com", "ad-proxy.spotify.com",
    "adsgtm.spotify.com", "ads-fa.cdn.spotify.com", "ads-sp-lon.cdn.spotify.com",
    "heads-fa.spotify.com", "heads-ak.spotify.com.edgesuite.net",
    "aet.spotify.com",
    # X 2 条
    "static.ads-twitter.com", "probe.twitter.com",
    # Reddit 4 条
    "ads.reddit.com", "ads-api.reddit.com", "ads-partner.reddit.com", "ads2.reddit.com",
    # 全网补查 19 条（AdGuard DNS、AdRules、AWAvenue、HaGeZi Pro、EasyList China 交叉核对）
    "ads.youtube.com", "googleads.g.doubleclick.net", "securepubads.g.doubleclick.net",
    "adservice.google.com", "ads.inmobi.com", "ads-api.tiktok.com",
    "ads-sg.tiktok.com", "ads.digital.disneyadvertising.com", "ad.kakao.com",
    "analytics.pinterest.com", "api-adservices.apple.com", "ads3-normal.zijieapi.com",
    "ads.google.cn", "adsdk.microsoft.com", "ads-api-o.api.leiniao.com",
    "ad.tiktokv.us", "ads-ie.tiktokw.eu",
]

# 2026-12-10 检查删掉的过宽关键词：wixsite 会拦所有 Wix 免费站，
# pancakeswap 是加密交易所不是广告，fb-* 是 Facebook 申诉/标准页
REMOVED_KEYWORDS = {
    "wixsite.com", "pancakeswap",
    "fb-business-appeal", "fb-community-standards",
    "fb-restriction-appeal", "fb-restriction-case",
}

# 绝不合并到的父域：公共后缀、共享基础设施
PUBLIC_SUFFIX_2 = {
    "com.cn", "net.cn", "org.cn", "gov.cn", "ac.cn",
    "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk",
    "com.br", "net.br", "org.br", "com.au", "net.au", "org.au",
    "co.jp", "ne.jp", "or.jp", "ac.jp", "go.jp",
    "co.kr", "or.kr", "ne.kr", "com.tw", "com.hk", "com.sg",
    "co.in", "co.nz", "com.ar", "com.mx", "com.tr", "com.pl",
}
SHARED_HOSTS = {
    "cloudfront.net", "amazonaws.com", "googleapis.com", "gstatic.com",
    "akamaihd.net", "akamaized.net", "github.io", "firebaseapp.com",
    "web.app", "run.app", "appspot.com", "azurewebsites.net",
    "herokuapp.com", "netlify.app", "vercel.app", "pages.dev",
    "workers.dev", "cloudflare.com", "fastly.net", "s3.amazonaws.com",
}

DOMAIN_RE = re.compile(r"^[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9\-]{0,61}[a-z0-9])?)+$")

def extract(text):
    out = set()
    for raw in text.splitlines():
        line = raw.strip()
        if not line or line.startswith(("!", "#", "[")):
            continue
        m = re.match(r"^\|\|([A-Za-z0-9\-\.]+)\^", line)
        if m:
            out.add(m.group(1).lower()); continue
        m = re.match(r"^(?:0\.0\.0\.0|127\.0\.0\.1)\s+([A-Za-z0-9\-\.]+)$", line)
        if m:
            out.add(m.group(1).lower()); continue
        m = re.match(r"^DOMAIN(?:-SUFFIX)?,([A-Za-z0-9\-\.]+)(?:,.*)?$", line)
        if m:
            out.add(m.group(1).lower()); continue
        m = re.match(r"^([A-Za-z0-9\-\.]+\.[a-z]{2,})$", line)
        if m:
            out.add(m.group(1).lower())
    return out

def clean(d):
    d = d.lower().strip().strip(".")
    if not d or "_" in d or "*" in d or "/" in d or "?" in d or " " in d:
        return None
    if len(d) > 253 or not DOMAIN_RE.match(d):
        return None
    if d in ALLOWLIST or d in PROTECTED:
        return None
    return d

def fetch(url):
    req = urllib.request.Request(url, headers={"User-Agent": "DS-AdBlock/1.0"})
    return urllib.request.urlopen(req, timeout=30).read().decode("utf-8", "ignore")

def is_private_ip(cidr):
    ip = cidr.split("/")[0]
    return (ip.startswith("0.") or ip.startswith("10.") or ip.startswith("192.168.")
            or re.match(r"^172\.(1[6-9]|2[0-9]|3[01])\.", ip) is not None
            or ip.startswith("100.64."))

def drop_parent_redundant(domains):
    s = set(domains)
    out = []
    for d in sorted(s):
        parts = d.split(".")
        redundant = False
        for i in range(1, len(parts) - 1):
            if ".".join(parts[i:]) in s:
                redundant = True
                break
        if not redundant:
            out.append(d)
    return set(out), len(s) - len(out)

def collapse_parents(domains):
    s = set(domains)
    parent_members = defaultdict(list)
    for d in s:
        parts = d.split(".")
        if len(parts) >= 3:
            parent_members[".".join(parts[1:])].append(d)
    collapsed = 0
    for parent, members in list(parent_members.items()):
        if len(members) < COLLAPSE_MIN:
            continue
        # 2026-12-10 战地无疆事件：绝不合并到裸主域名（只有 2 段，如 qq.com、
        # baidu.com）。>=10 个广告子域也不能因此拦掉整个主站——登录、游戏服、
        # 主站都在同一个主域名下面。只合并到 3 段以上的父域（如 ads.example.com）。
        if parent.count(".") == 1:
            continue
        apex = ".".join(parent.split(".")[-2:])
        if apex in PUBLIC_SUFFIX_2 or parent in PUBLIC_SUFFIX_2:
            continue
        if parent in SHARED_HOSTS or apex in SHARED_HOSTS:
            continue
        if parent in ALLOWLIST or parent in PROTECTED or apex in ALLOWLIST:
            continue
        # 父域本身是共享后缀的子域（*.run.app 等）不合并
        if any(parent.endswith("." + h) for h in SHARED_HOSTS):
            continue
        # 父域是主站的子域（如 *.google.com）不合并，避免扩大到整个主站服务
        if any(parent == a or parent.endswith("." + a) for a in ALLOWLIST):
            continue
        for d in members:
            s.discard(d)
        s.add(parent)
        collapsed += len(members) - 1
    return s, collapsed

def main():
    out_dir = pathlib.Path(__file__).parent / "output"
    (out_dir / "clash").mkdir(parents=True, exist_ok=True)
    counts, per_source = Counter(), {}
    keywords, ip_cidrs, url_regex = set(), set(), set()
    bm_domains = set()
    for name, url in SOURCES.items():
        try:
            txt = fetch(url)
        except Exception as e:
            print(f"{name}: 拉取失败 {e}", file=sys.stderr)
            continue
        ds = {c for raw in extract(txt) if (c := clean(raw))}
        per_source[name] = len(ds)
        print(f"{name}: 原始 {len(txt.splitlines())} 行 -> 域名 {len(ds)} 条")
        if name.startswith("blackmatrix7"):
            bm_domains |= ds
            # 关键词 / IP / 正则单独取
            for _line in txt.splitlines():
                _parts = _line.strip().split(",")
                if len(_parts) >= 2 and _parts[0] == "DOMAIN-KEYWORD":
                    keywords.add(_parts[1])
                elif len(_parts) >= 2 and _parts[0] == "IP-CIDR":
                    ip_cidrs.add(_parts[1])
                elif len(_parts) >= 2 and _parts[0] == "URL-REGEX":
                    url_regex.add(_parts[1])
        else:
            for d in ds:
                counts[d] += 1
    for d in bm_domains:
        counts[d] += 1
    per_source["blackmatrix7(合并)"] = len(bm_domains)
    union_n = sum(1 for v in counts.values() if v >= 1)
    kept = {d for d, v in counts.items() if v >= MIN_SOURCES}
    print(f"并集 {union_n} 条 -> 至少 {MIN_SOURCES} 家源 {len(kept)} 条")
    own_added = 0
    for d in OWN_AD_DOMAINS:
        if d not in kept:
            own_added += 1
        kept.add(d)
    print(f"我们自己补的域名：{len(OWN_AD_DOMAINS)} 条，其中源里没有、强制加入 {own_added} 条")
    # 关键词清理
    removed_kw = keywords & REMOVED_KEYWORDS
    keywords -= REMOVED_KEYWORDS
    print(f"删掉过宽关键词 {len(removed_kw)} 条：{sorted(removed_kw)}，剩 {len(keywords)} 条")
    # IP 清理：私有段
    priv = {c for c in ip_cidrs if is_private_ip(c)}
    ip_cidrs -= priv
    print(f"删掉私有 IP 段 {len(priv)} 条：{sorted(priv)}，剩 {len(ip_cidrs)} 条")
    print(f"blackmatrix7 关键词 {len(keywords)} 条、IP 段 {len(ip_cidrs)} 条、URL 正则 {len(url_regex)} 条（只进小火箭版，Clash 不支持 URL 正则）")
    # 二次保护
    kept = {d for d in kept if d not in ALLOWLIST and d not in PROTECTED}
    # 无损去重 1：父后缀已在表里
    kept, n1 = drop_parent_redundant(kept)
    print(f"父后缀冗余去掉 {n1} 条")
    # 无损去重 2：关键词已覆盖
    before = len(kept)
    kept = {d for d in kept if not any(k in d for k in keywords)}
    print(f"关键词已覆盖去掉 {before - len(kept)} 条")
    # 父域合并
    kept, n3 = collapse_parents(kept)
    print(f"父域合并去掉 {n3} 条")
    kept, n4 = drop_parent_redundant(kept)
    print(f"合并后再次去父冗余 {n4} 条")
    kept = {d for d in kept if d not in ALLOWLIST and d not in PROTECTED}
    # 自己补的域名不能被上面几步误伤：再加回来
    for d in OWN_AD_DOMAINS:
        kept.add(d)
    # 最后一道防线（2026-12-10 战地无疆事件）：主站 / 主 API 绝不能出现在
    # 最终结果里。万一哪天上游又加了新的主域名、或合并逻辑又出问题，
    # 脚本直接报错退出，绝不悄悄生成一份会断网的规则集。
    leaked = sorted(kept & (ALLOWLIST | PROTECTED))
    if leaked:
        print(f"错误：主站域名被拦，拒绝生成：{leaked}", file=sys.stderr)
        print("请把它们加进 ALLOWLIST / PROTECTED，或修合并逻辑后再跑。", file=sys.stderr)
        sys.exit(1)
    domains = sorted(kept)
    total = len(domains) + len(keywords) + len(ip_cidrs) + len(url_regex)
    print(f"最终：域名 {len(domains)} 条 + 关键词 {len(keywords)} 条 + IP 段 {len(ip_cidrs)} 条 + URL 正则 {len(url_regex)} 条 = {total} 条")
    print(f"相对 v1 484673 条，精简 {(484673 - total) / 484673 * 100:.1f}%")
    now = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).strftime("%Y-%m-%d %H:%M:%S")
    header = (
        "# NAME: DS-AdBlock\n"
        "# AUTHOR: D·S\n"
        "# REPO: https://github.com/qzls888/shadowrocket-rules\n"
        f"# UPDATED: {now} +0800\n"
        "# DESCRIPTION: DS 去广告规则集 v2 精简版（我们自己的系统）。只留至少 2 家源都认的域名，父后缀冗余、关键词已覆盖的去掉，>=10 子域的追踪父域合并为一条；只拦广告/追踪域名，不拦主站。\n"
        f"# TOTAL: {total}\n"
    )
    sr_path = out_dir / "DS-AdBlock.list"
    sr_path.write_text(header
        + "".join(f"DOMAIN-SUFFIX,{d}\n" for d in domains)
        + "".join(f"DOMAIN-KEYWORD,{k}\n" for k in sorted(keywords))
        + "".join(f"IP-CIDR,{c}\n" for c in sorted(ip_cidrs))
        + "".join(f"URL-REGEX,{r}\n" for r in sorted(url_regex)), encoding="utf-8")
    clash_path = out_dir / "clash" / "ds-reject.txt"
    clash_path.write_text("".join(f"DOMAIN-SUFFIX,{d},⛔ 广告拦截\n" for d in domains)
        + "".join(f"DOMAIN-KEYWORD,{k},⛔ 广告拦截\n" for k in sorted(keywords))
        + "".join(f"IP-CIDR,{c},⛔ 广告拦截\n" for c in sorted(ip_cidrs)), encoding="utf-8")
    readme = (
        "# DS 去广告规则集\n\n"
        "我们自己的去广告系统，不直接用任何一家上游的原文件。\n\n"
        f"更新时间：{now} +0800\n\n"
        f"总数：{total} 条（域名 {len(domains)} + 关键词 {len(keywords)} + IP 段 {len(ip_cidrs)} + URL 正则 {len(url_regex)}，URL 正则只在小火箭版里）\n\n"
        f"相对 v1 的 484,673 条，精简 {(484673 - total) / 484673 * 100:.1f}%。\n\n"
        "## 原料（7 个源，只当原料）\n\n"
        + "".join(f"- {k}: {v} 条（本轮提取后）\n" for k, v in per_source.items())
        + "\n## 我们自己的筛选（v2 精简版）\n\n"
        "- 只取裸域名，丢掉 URL 片段、JS 文件名、通配符等非域名条目\n"
        "- 去重、排序\n"
        "- 误拦保护：主站域名和主 API 域名绝不拦（比如 spotify.com、reddit.com、youtube.com 本身，以及 spclient.wg.spotify.com、gql-fed.reddit.com、youtubei.googleapis.com）\n"
        "- 至少 2 家源都认才留，单家源的一次性、随机长尾域名全部去掉\n"
        "- 父后缀已在表里、关键词已覆盖的域名去掉；同一父域下 >=10 个子域名合并为父域一条（公共后缀、共享基础设施、主站不合并）\n"
        "- 删掉过宽关键词 wixsite.com、pancakeswap、Facebook 申诉页等，删掉私有 IP 段\n"
        f"- 强制加入我们自己核对过的广告域名 {len(OWN_AD_DOMAINS)} 条（Spotify / X / Reddit / 全网补查 19 条）\n\n"
        "## 文件\n\n"
        "- `DS-AdBlock.list`：小火箭 RULE-SET 用\n"
        "- `clash/ds-reject.txt`：Clash rule-provider（classical）用\n"
        "- `build_ds_adblock.py`：生成脚本，每周跑一次即可更新\n\n"
        "## 更新方法\n\n"
        "```\npython3 build_ds_adblock.py\n```\n\n"
        "跑完验算通过后，把两个文件推到仓库，再更新 .conf / clash-verge.yaml 里的引用。\n"
    )
    (out_dir / "DS-AdBlock-README.md").write_text(readme, encoding="utf-8")
    print(f"已写：{sr_path}、{clash_path}、README")

if __name__ == "__main__":
    main()

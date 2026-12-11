# DS 去广告规则集

我们自己的去广告系统，不直接用任何一家上游的原文件。

更新时间：2026-12-10 22:06:43 +0800

总数：230217 条（域名 229444 + 关键词 272 + IP 段 487 + URL 正则 14，URL 正则只在小火箭版里）

相对 v1 的 484,673 条，精简 52.5%。

## 原料（7 个源，只当原料）

- AdGuardDNS: 201994 条（本轮提取后）
- AdRulesDNS: 223672 条（本轮提取后）
- AWAvenue: 977 条（本轮提取后）
- HaGeZiPro: 234260 条（本轮提取后）
- EasyListChina: 6195 条（本轮提取后）
- anti-AD: 102452 条（本轮提取后）
- blackmatrix7_Advertising: 0 条（本轮提取后）
- blackmatrix7_Advertising_Domain: 290176 条（本轮提取后）
- blackmatrix7(合并): 290176 条（本轮提取后）

## 我们自己的筛选（v2 精简版）

- 只取裸域名，丢掉 URL 片段、JS 文件名、通配符等非域名条目
- 去重、排序
- 误拦保护：主站域名和主 API 域名绝不拦（比如 spotify.com、reddit.com、youtube.com 本身，以及 spclient.wg.spotify.com、gql-fed.reddit.com、youtubei.googleapis.com）
- 至少 2 家源都认才留，单家源的一次性、随机长尾域名全部去掉
- 父后缀已在表里、关键词已覆盖的域名去掉；同一父域下 >=10 个子域名合并为父域一条（公共后缀、共享基础设施、主站不合并）
- 删掉过宽关键词 wixsite.com、pancakeswap、Facebook 申诉页等，删掉私有 IP 段
- 强制加入我们自己核对过的广告域名 44 条（Spotify / X / Reddit / 全网补查 19 条）

## 文件

- `DS-AdBlock.list`：小火箭 RULE-SET 用
- `clash/ds-reject.txt`：Clash rule-provider（classical）用
- `build_ds_adblock.py`：生成脚本，每周跑一次即可更新

## 更新方法

```
python3 build_ds_adblock.py
```

跑完验算通过后，把两个文件推到仓库，再更新 .conf / clash-verge.yaml 里的引用。

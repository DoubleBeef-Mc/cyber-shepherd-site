#!/usr/bin/env python3
"""赛博牧羊人 信息收集流水线原型 v1
无登录实测 + 一轮真实扫描: 抓取 -> 关键词过滤 -> 六维启发式评分 -> 候选清单
用法: python3 scan.py [--out DIR]
输出: scan-YYYYMMDD-HHMM.md / .json (含每源实测结果与候选)
"""
import gzip, json, re, sys, time, urllib.request, urllib.parse, xml.etree.ElementTree as ET
from datetime import datetime, timezone, timedelta
from pathlib import Path

UA = {"User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/130 Safari/537.36", "Accept-Encoding": "gzip, br"}
KEYWORDS = ["免费额度","学生优惠","试用","credits","free tier","限时","首发","邀请码","绑卡",
            "羊毛","0元","赠送","student","startup credits","no credit card","free","免费",
            "giveaway","launch","beta","waitlist","discount","优惠","活动",
            # 2026-12-31 七类扩围: 比赛/赚钱/创业扶持/开源变现/政策 (此前关键词只围羊毛转, 新类源加了也打不出分)
            "黑客松","hackathon","大赛","奖金","prize","创业扶持","startup program","accelerator",
            "孵化","赏金","bounty","grant","资助","征求意见","生成式人工智能","备案","sponsors",
            "接单","freelance","新模型","模型发布","earn"]
STRONG = ["免费额度","student","credits","free tier","no credit card","学生优惠","邀请码","羊毛","0元","赠送","startup credits","always free","免费服务器","免费云服务器",
          "黑客松","hackathon","奖金","赏金","bounty","创业扶持","征求意见","prize pool","grant program"]

def fetch(url, timeout=15):
    t0 = time.time()
    try:
        req = urllib.request.Request(url, headers=UA)
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read(2_000_000)
            enc = r.headers.get("Content-Encoding", "")
            if enc == "gzip":
                try: body = gzip.decompress(body)
                except Exception: pass
            elif enc == "br":
                try:
                    import brotli; body = brotli.decompress(body)
                except Exception: pass
            return r.status, body, round((time.time()-t0)*1000)
    except Exception as e:
        code = getattr(e, "code", None)
        return code or 0, str(e).encode(), round((time.time()-t0)*1000)

def parse_feed(body):
    items = []
    try:
        root = ET.fromstring(body)
    except Exception:
        return items
    for it in root.iter():
        if it.tag.endswith("item") or it.tag.endswith("entry"):
            title = link = summary = ""
            for ch in it:
                if ch.tag.endswith("title"): title = (ch.text or "").strip()
                if ch.tag.endswith("link"):
                    link = (ch.text or ch.get("href") or "").strip()
                if ch.tag.endswith(("summary", "description", "content")) and ch.text:
                    summary = re.sub(r"\s+", " ", re.sub("<[^>]+>", " ", ch.text)).strip()
            if title:
                # 标题常只有版本号/模型名, 带上摘要片段才能命中免费/额度关键词
                full = title if not summary else f"{title} — {summary}"
                items.append({"title": full[:200], "url": link})
    return items[:50]

SOURCES = [
    # (name, layer, url, kind)
    ("OpenAI blog RSS", "A一手", "https://openai.com/news/rss.xml", "feed"),
    ("Google AI blog RSS", "A一手", "https://blog.google/technology/ai/rss/", "feed"),
    ("HuggingFace blog RSS", "A一手", "https://huggingface.co/blog/feed.xml", "feed"),
    ("HF daily papers API", "A一手", "https://huggingface.co/api/daily_papers", "hf_papers"),
    ("GitHub new AI repos", "A一手", "https://api.github.com/search/repositories?q=" +
        urllib.parse.quote("AI created:>" + (datetime.now(timezone.utc)-timedelta(days=3)).strftime("%Y-%m-%d")) +
        "&sort=stars&order=desc&per_page=15", "gh_repos"),
    ("HN Algolia (free AI)", "A一手", "https://hn.algolia.com/api/v1/search_by_date?query=" +
        urllib.parse.quote("free AI credits OR free tier") + "&tags=story&hitsPerPage=15", "hn"),
    ("Product Hunt feed", "A一手", "https://www.producthunt.com/feed", "feed"),
    ("V2EX hot API", "B社区", "https://www.v2ex.com/api/topics/hot.json", "v2ex"),
    ("LINUX DO latest RSS", "B社区", "https://linux.do/latest.rss", "feed"),
    ("Reddit r/LocalLLaMA RSS", "B社区", "https://www.reddit.com/r/LocalLLaMA/.rss", "feed"),
    ("Bilibili search API", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" +
        urllib.parse.quote("AI免费额度"), "bilibili"),
    ("量子位 RSS", "C聚合", "https://www.qbitai.com/feed", "feed"),
    ("RSSHub public: bilibili search", "B社区", "https://rsshub.app/bilibili/search/keyword/" +
        urllib.parse.quote("AI免费额度"), "feed"),
    ("RSSHub public: v2ex hot", "B社区", "https://rsshub.app/v2ex/topics/hot", "feed"),
    ("TLDR AI feed", "C聚合", "https://tldr.tech/api/rss/ai", "feed"),
    ("The Rundown AI RSS", "C聚合", "https://www.therundown.ai/feed", "feed"),
]

SOURCES += [
    # A一手官方 (2026-12-14 实测, 只保留通的)
    ("DeepSeek API docs news", "A一手官方", "https://api-docs.deepseek.com/news/news250120", "page"),
    ("阿里云百炼帮助中心", "A一手官方", "https://help.aliyun.com/zh/model-studio/", "page"),
    ("火山方舟 Ark", "A一手官方", "https://www.volcengine.com/product/ark", "page"),
    ("腾讯云官网", "A一手官方", "https://cloud.tencent.com/", "page"),
    ("百度智能云官网", "A一手官方", "https://cloud.baidu.com/", "page"),
    ("Kimi/Moonshot 平台文档", "A一手官方", "https://platform.moonshot.cn/docs/intro", "page"),
    ("MiniMax 平台文档", "A一手官方", "https://platform.minimaxi.com/docs/guides/models-intro", "page"),
    ("ModelScope 魔搭", "A一手官方", "https://modelscope.cn/", "page"),
    ("Kaggle blog (Medium feed)", "A一手官方", "https://medium.com/feed/kaggle-blog", "feed"),
    ("Modal blog page", "A一手官方", "https://modal.com/blog", "page"),
    ("Cloudflare blog RSS", "A一手官方", "https://blog.cloudflare.com/rss/", "feed"),
    ("NVIDIA blog RSS", "A一手官方", "https://blogs.nvidia.com/feed/", "feed"),
    ("Azure blog RSS", "A一手官方", "https://azure.microsoft.com/en-us/blog/feed/", "feed"),
    ("AWS blog RSS", "A一手官方", "https://aws.amazon.com/blogs/aws/feed/", "feed"),
    ("Google Cloud blog RSS", "A一手官方", "https://cloudblog.withgoogle.com/rss/", "feed"),
    # C聚合/精选
    ("AIHOT 卡兹克精选", "C聚合/精选", "https://aihot.news/feed.xml", "feed"),
]

# ---- 2026-12-14 扩源实测新增 (129+39 候选逐个实测, 只保留通的; 失败清单见 PIPELINE-STATUS.md) ----
SOURCES += [
    # 1 国内大模型厂商官方 (页面哨兵: 文案变化才再报)
    ("智谱AI官网", "A官方·国内模型", "https://www.zhipuai.cn/", "page"),
    ("面壁智能", "A官方·国内模型", "https://modelbest.cn/", "page"),
    ("商汤科技", "A官方·国内模型", "https://www.sensetime.com/cn", "page"),
    ("通义千问", "A官方·国内模型", "https://tongyi.aliyun.com/", "page"),
    ("百度千帆", "A官方·国内模型", "https://cloud.baidu.com/product/qianfan", "page"),
    ("华为盘古", "A官方·国内模型", "https://www.huaweicloud.com/product/pangu.html", "page"),
    ("快手可灵", "A官方·国内模型", "https://klingai.com/", "page"),
    ("硅基流动官网", "A官方·国内模型", "https://siliconflow.cn/", "page"),
    # 2 云厂商活动/免费层
    ("阿里云免费试用", "A官方·云厂商", "https://free.aliyun.com/", "page"),
    ("腾讯云活动", "A官方·云厂商", "https://cloud.tencent.com/act", "page"),
    ("腾讯云免费专区", "A官方·云厂商", "https://cloud.tencent.com/act/free", "page"),
    ("华为云活动", "A官方·云厂商", "https://activity.huaweicloud.com/", "page"),
    ("百度智能云活动", "A官方·云厂商", "https://cloud.baidu.com/campaign/index.html", "page"),
    ("京东云", "A官方·云厂商", "https://www.jdcloud.com/", "page"),
    ("Oracle云免费层", "A官方·云厂商", "https://www.oracle.com/cloud/free/", "page"),
    ("Cloudflare计划页", "A官方·云厂商", "https://www.cloudflare.com/plans/", "page"),
    ("Vercel定价", "A官方·云厂商", "https://vercel.com/pricing", "page"),
    ("Vercel blog Atom", "A官方·云厂商", "https://vercel.com/atom", "feed"),
    ("Netlify定价", "A官方·云厂商", "https://www.netlify.com/pricing/", "page"),
    ("Render定价", "A官方·云厂商", "https://render.com/pricing", "page"),
    ("Render blog feed", "A官方·云厂商", "https://render.com/blog/feed.xml", "feed"),
    ("Railway定价", "A官方·云厂商", "https://railway.com/pricing", "page"),
    ("Railway blog RSS", "A官方·云厂商", "https://blog.railway.com/rss.xml", "feed"),
    ("Fly.io定价", "A官方·云厂商", "https://fly.io/docs/about/pricing/", "page"),
    ("Fly.io blog feed", "A官方·云厂商", "https://fly.io/blog/feed.xml", "feed"),
    ("Supabase定价", "A官方·云厂商", "https://supabase.com/pricing", "page"),
    ("Supabase blog RSS", "A官方·云厂商", "https://supabase.com/rss.xml", "feed"),
    ("Neon定价", "A官方·云厂商", "https://neon.tech/pricing", "page"),
    ("Neon blog RSS", "A官方·云厂商", "https://neon.tech/blog/rss.xml", "feed"),
    ("Turso定价", "A官方·云厂商", "https://turso.tech/pricing", "page"),
    ("Upstash定价", "A官方·云厂商", "https://upstash.com/pricing", "page"),
    ("Modal定价", "A官方·云厂商", "https://modal.com/pricing", "page"),
    ("Together定价", "A官方·云厂商", "https://www.together.ai/pricing", "page"),
    ("Together blog RSS", "A官方·云厂商", "https://www.together.ai/blog/rss.xml", "feed"),
    ("Fireworks定价", "A官方·云厂商", "https://fireworks.ai/pricing", "page"),
    ("Fireworks blog", "A官方·云厂商", "https://fireworks.ai/blog", "page"),
    ("RunPod blog", "A官方·云厂商", "https://www.runpod.io/blog", "page"),
    ("AWS免费层", "A官方·云厂商", "https://aws.amazon.com/free/", "page"),
    ("Azure免费层", "A官方·云厂商", "https://azure.microsoft.com/en-us/free/", "page"),
    ("GCP免费层", "A官方·云厂商", "https://cloud.google.com/free", "page"),
    # 3 海外模型厂商
    ("Google DeepMind blog RSS", "A官方·海外模型", "https://deepmind.google/blog/rss.xml", "feed"),
    ("Mistral RSS", "A官方·海外模型", "https://mistral.ai/rss.xml", "feed"),
    ("Perplexity changelog", "A官方·海外模型", "https://www.perplexity.ai/changelog", "page"),
    ("OpenAI API定价", "A官方·海外模型", "https://openai.com/api/pricing/", "page"),
    ("OpenAI changelog", "A官方·海外模型", "https://platform.openai.com/docs/changelog", "page"),
    ("Gemini API changelog", "A官方·海外模型", "https://ai.google.dev/gemini-api/docs/changelog", "page"),
    ("Anthropic定价", "A官方·海外模型", "https://www.anthropic.com/pricing", "page"),
    ("HF定价", "A官方·海外模型", "https://huggingface.co/pricing", "page"),
    ("Google开发者blog RSS", "A官方·海外模型", "https://developers.googleblog.com/feeds/posts/default", "feed"),
    # 4 开发者/学生福利
    ("GitHub Education", "A官方·学生福利", "https://education.github.com/", "page"),
    ("GitHub blog RSS", "A官方·学生福利", "https://github.blog/feed/", "feed"),
    ("Azure学生免费", "A官方·学生福利", "https://azure.microsoft.com/en-us/free/students/", "page"),
    ("GCP学生", "A官方·学生福利", "https://cloud.google.com/edu/students", "page"),
    ("AWS Educate", "A官方·学生福利", "https://aws.amazon.com/education/awseducate/", "page"),
    ("Notion教育版", "A官方·学生福利", "https://www.notion.com/product/notion-for-education", "page"),
    ("Figma教育版", "A官方·学生福利", "https://www.figma.com/education/", "page"),
    ("Let's Encrypt", "A官方·学生福利", "https://letsencrypt.org/", "page"),
    ("JetBrains blog RSS", "A官方·学生福利", "https://blog.jetbrains.com/feed/", "feed"),
    # 5 聚合/精选
    ("Ben's Bites RSS", "C聚合", "https://www.bensbites.com/feed", "feed"),
    ("InfoQ中文 RSS", "C聚合", "https://www.infoq.cn/feed", "feed"),
    ("IT之家 RSS", "C聚合", "https://www.ithome.com/rss/", "feed"),
    ("雷锋网 RSS", "C聚合", "https://www.leiphone.com/feed", "feed"),
    ("少数派 RSS", "C聚合", "https://sspai.com/feed", "feed"),
    ("爱范儿 RSS", "C聚合", "https://www.ifanr.com/feed", "feed"),
    ("The Verge AI RSS", "C聚合", "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml", "feed"),
    ("TechCrunch AI RSS", "C聚合", "https://techcrunch.com/category/artificial-intelligence/feed/", "feed"),
    ("MIT Tech Review AI RSS", "C聚合", "https://www.technologyreview.com/topic/artificial-intelligence/feed/", "feed"),
    ("Ars Technica AI RSS", "C聚合", "https://arstechnica.com/ai/feed/", "feed"),
    ("HN frontpage RSS", "C聚合", "https://hnrss.org/frontpage", "feed"),
    ("Show HN RSS", "C聚合", "https://hnrss.org/show", "feed"),
    ("Lobsters RSS", "C聚合", "https://lobste.rs/rss", "feed"),
    ("arXiv cs.AI RSS", "C聚合", "https://rss.arxiv.org/rss/cs.AI", "feed"),
    ("arXiv cs.CL RSS", "C聚合", "https://rss.arxiv.org/rss/cs.CL", "feed"),
    ("Papers With Code", "C聚合", "https://paperswithcode.com/", "page"),
    ("GitHub Trending", "C聚合", "https://github.com/trending", "page"),
    # 6 社区线索
    ("V2EX分享节点", "B社区", "https://www.v2ex.com/api/topics/show.json?node_name=share", "v2ex"),
    ("B站搜索-学生优惠AI", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" + urllib.parse.quote("学生优惠AI"), "bilibili"),
    ("B站搜索-免费GPU", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" + urllib.parse.quote("免费GPU"), "bilibili"),
    ("B站搜索-AI白嫖", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" + urllib.parse.quote("AI白嫖"), "bilibili"),
    # 2026-12-18 Altare 漏检复盘: 关键词此前全围 AI 转, 免费主机/云服务器这类小厂 Always Free 没覆盖
    ("B站搜索-免费服务器", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" + urllib.parse.quote("免费服务器"), "bilibili"),
    ("HN Algolia (always free server)", "B社区", "https://hn.algolia.com/api/v1/search_by_date?query=" +
        urllib.parse.quote("free server") + "&tags=story&hitsPerPage=15", "hn"),  # 2026-12-31: 原查询太窄恒 0 命中, 放宽
    # 2026-12-18 小厂发现补源 (Altare 漏检复盘): 清单 diff + 聚合 + 社区收窄, 均免登录低频
    ("Altare定价", "A官方·小厂主机", "https://altare.gg/en/pricing", "page"),
    ("Altare免费档帮助", "A官方·小厂主机", "https://altare.gg/en/help/billing/free-package-limits", "page"),
    # 2026-12-18 晚新源首轮 B站线索抓到 weeny.cloud, 官方核验后加哨兵
    ("Weeny免费档", "A官方·小厂主机", "https://weeny.cloud/free", "page"),
    ("Weeny定价", "A官方·小厂主机", "https://weeny.cloud/pricing", "page"),
    ("中文免费清单 taofai data.json", "C聚合·清单", "https://taofai.com/data.json", "taofai"),
    ("free-for-dev commits", "C聚合·清单", "https://github.com/ripienaar/free-for-dev/commits.atom", "feed"),
    ("Awesome-Web-Hosting commits", "C聚合·清单", "https://github.com/nuhmanpk/Awesome-Web-Hosting/commits.atom", "feed"),
    ("DevHunt周榜", "C聚合", "https://devhunt.org/feed/weekly.xml", "feed"),
    ("Product Hunt开发者工具", "A一手", "https://www.producthunt.com/feed?category=developer-tools", "feed"),
    ("Uneed新品API", "C聚合", "https://mcp.uneed.best/v1/launches?limit=50", "uneed"),
    ("V2EX分享创造节点", "B社区", "https://www.v2ex.com/api/topics/show.json?node_name=create", "v2ex"),
    ("B站搜索-白嫖服务器", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" + urllib.parse.quote("白嫖服务器"), "bilibili"),
    ("B站搜索-免费云服务器", "B社区", "https://api.bilibili.com/x/web-interface/search/all/v2?keyword=" + urllib.parse.quote("免费云服务器"), "bilibili"),
]

# ---- 2026-12-19 厂商公告源补强 (同行日报复盘: 人家盯厂商公告/社交, 我们此前只盯官网活动页) ----
# 原则: 博客/changelog feed > GitHub releases > 定价/活动页哨兵; 逐个实测 200 且有条目才加。
# JS 空壳未加: 蚂蚁MaaS/智谱BigModel/Sophteam/TokenRouter/OpenCode Zen 页 (官网已核实, 见汇报), 靠 feed/releases/转发补。
SOURCES += [
    # 小厂聚合平台 (同行 8 条反推 + 同类)
    ("Freebuff blog RSS", "A官方·小厂聚合", "https://freebuff.com/blog/rss.xml", "feed10"),
    ("Freebuff官网", "A官方·小厂聚合", "https://freebuff.com/", "page"),
    ("OpenCode releases", "A官方·小厂聚合", "https://github.com/anomalyco/opencode/releases.atom", "feed"),
    ("玻尔科学空间", "A官方·小厂聚合", "https://www.bohrium.com/", "page"),
    ("OpenRouter blog feed", "A官方·聚合API", "https://openrouter.ai/blog/feed.xml", "feed10"),
    ("OpenRouter免费模型页", "A官方·聚合API", "https://openrouter.ai/models?max_price=0", "page"),
    ("Novita定价", "A官方·聚合API", "https://novita.ai/pricing", "page"),
    ("Cerebras官网", "A官方·聚合API", "https://www.cerebras.ai/", "page"),
    ("Cerebras定价", "A官方·聚合API", "https://www.cerebras.ai/pricing", "page"),
    ("SambaNova blog RSS", "A官方·聚合API", "https://sambanova.ai/blog/rss.xml", "feed10"),
    ("Cohere定价", "A官方·海外模型", "https://cohere.com/pricing", "page"),
    ("Mistral news RSS", "A官方·海外模型", "https://mistral.ai/news/rss", "feed10"),
    ("Mistral定价", "A官方·海外模型", "https://mistral.ai/pricing", "page"),
    ("Replicate blog RSS", "A官方·聚合API", "https://replicate.com/blog/rss", "feed10"),
    ("Replicate定价", "A官方·聚合API", "https://replicate.com/pricing", "page"),
    ("Fal定价", "A官方·聚合API", "https://fal.ai/pricing", "page"),
    ("Modal blog Atom", "A官方·云厂商", "https://modal.com/blog/atom.xml", "feed10"),
    # 编程工具公告 (免费额度常在这里首发)
    ("Cursor changelog", "A官方·编程工具", "https://cursor.com/changelog", "page"),
    ("Windsurf changelog", "A官方·编程工具", "https://windsurf.com/changelog", "page"),
    ("Qoder官网", "A官方·编程工具", "https://qoder.com/", "page"),
    ("通义灵码", "A官方·编程工具", "https://lingma.aliyun.com/", "page"),
    ("Cline releases", "A官方·编程工具", "https://github.com/cline/cline/releases.atom", "feed"),
    ("Continue releases", "A官方·编程工具", "https://github.com/continuedev/continue/releases.atom", "feed"),
    ("CherryStudio releases", "A官方·编程工具", "https://github.com/CherryHQ/cherry-studio/releases.atom", "feed"),
    ("GitHub changelog feed", "A官方·编程工具", "https://github.blog/changelog/feed/", "feed"),
    # 国内 MaaS / 云活动页 (此前只有官网首页, 活动文案在产品/活动页)
    ("腾讯TokenHub产品页", "A官方·国内MaaS", "https://cloud.tencent.com/product/tokenhub", "page"),
    ("阿里云百炼产品页", "A官方·国内MaaS", "https://www.aliyun.com/product/bailian", "page"),
    ("华为云ModelArts", "A官方·国内MaaS", "https://www.huaweicloud.com/product/modelarts.html", "page"),
    ("阿里云活动", "A官方·云厂商", "https://www.aliyun.com/activity", "page"),
    ("京东云活动", "A官方·云厂商", "https://www.jdcloud.com/cn/activity", "page"),
    ("七牛云活动", "A官方·云厂商", "https://www.qiniu.com/activity", "page"),
    ("UCloud官网", "A官方·云厂商", "https://www.ucloud.cn/", "page"),
    ("即梦AI", "A官方·国内模型", "https://jimeng.jianying.com/", "page"),
    ("Gemini概览", "A官方·海外模型", "https://gemini.google/overview/", "page"),
    # 托管平台 changelog (免费档变更先在这里)
    ("Vercel changelog RSS", "A官方·云厂商", "https://vercel.com/changelog/rss.xml", "feed10"),  # 2026-12-31: 原页面 JS 空壳 items=0, RSS 实测通
    ("Supabase changelog", "A官方·云厂商", "https://supabase.com/changelog", "page"),
    ("Neon changelog", "A官方·云厂商", "https://neon.tech/changelog", "page"),
    ("Railway changelog", "A官方·云厂商", "https://railway.com/changelog", "page"),
    ("Render changelog", "A官方·云厂商", "https://render.com/changelog", "page"),
    ("Cloudflare changelog RSS", "A官方·云厂商", "https://developers.cloudflare.com/changelog/rss.xml", "feed10"),  # 2026-12-31: 同上
    ("Deno blog feed", "A官方·云厂商", "https://deno.com/feed", "feed10"),
]


# ---- 2026-12-19 厂商公告源补源 (同行日报复盘: 厂商社交/公告频道是免费额度第一落点) ----
# 2026-12-19 实测后保留 38 源/34 家厂商; 13 个页面 200 但无关键词片段(JS/无免费文案)已剔除: 阶跃平台首页/零一/昆仑/AIGC2D/AI21/Liquid/DeepInfra/Hyperbolic/GMI/Baseten/Zen模型页/Devin/Vast
SOURCES += [
    # 国内模型厂商公告/changelog/定价
    ("阶跃星辰定价", "A官方·国内模型", "https://platform.stepfun.com/docs/zh/guides/pricing/details", "page"),
    ("百川智能平台文档", "A官方·国内模型", "https://platform.baichuan-ai.com/docs", "page"),
    ("豆包大模型产品页", "A官方·国内模型", "https://www.volcengine.com/product/doubao", "page"),
    ("火山方舟模型价格", "A官方·国内模型", "https://www.volcengine.com/docs/82379/1544106", "page"),
    ("腾讯混元TokenHub", "A官方·国内模型", "https://cloud.tencent.com/product/hunyuan", "page"),
    ("百炼产品动态", "A官方·国内模型", "https://help.aliyun.com/zh/model-studio/release-notes", "page"),
    ("百炼模型大全计费", "A官方·国内模型", "https://help.aliyun.com/zh/model-studio/models", "page"),
    ("讯飞开放平台", "A官方·国内模型", "https://www.xfyun.cn/", "page"),
    ("智谱ZCode changelog", "A官方·国内模型", "https://zcode.z.ai/cn/changelog", "page"),
    # 国内云/AI聚合平台
    ("七牛云资讯RSS", "A官方·聚合平台", "https://news.qiniu.com/rss.xml", "feed"),
    ("七牛Conatus免费活动", "A官方·聚合平台", "https://www.qiniu.com/ai/free-models/conatus-2026", "page"),
    ("七牛AI平台", "A官方·聚合平台", "https://www.qiniu.com/ai", "page"),
    ("302.AI blog RSS", "A官方·聚合平台", "https://302.ai/blog/feed", "feed"),
    ("302.AI定价", "A官方·聚合平台", "https://302.ai/pricing", "page"),
    ("TokenRouter blog", "A官方·聚合平台", "https://www.tokenrouter.com/blog/", "page"),
    ("TokenRouter模型列表", "A官方·聚合平台", "https://www.tokenrouter.com/models", "page"),
    ("OhMyGPT模型价格", "A官方·聚合平台", "https://www.ohmygpt.com/models", "page"),
    # 海外模型厂商
    ("xAI release notes", "A官方·海外模型", "https://docs.grok.com/developers/release-notes", "page"),
    ("Cohere changelog", "A官方·海外模型", "https://docs.cohere.com/v2/changelog", "page"),
    ("Reka news", "A官方·海外模型", "https://reka.ai/news", "page"),
    # 海外API聚合/推理平台
    ("Groq changelog", "A官方·聚合平台", "https://console.groq.com/docs/changelog", "page"),
    # 2026-12-31 删除 OpenRouter blog 页面哨兵: JS 空壳恒 items=0, 且已有 OpenRouter blog feed 重复覆盖
    ("Requesty blog RSS", "A官方·聚合平台", "https://www.requesty.ai/blog/rss.xml", "feed"),
    ("Portkey releases", "A官方·聚合平台", "https://github.com/Portkey-AI/gateway/releases.atom", "feed"),
    ("Helicone changelog", "A官方·聚合平台", "https://www.helicone.ai/changelog", "page"),
    ("LiteLLM releases", "A官方·聚合平台", "https://github.com/BerriAI/litellm/releases.atom", "feed"),
    ("Replicate changelog", "A官方·聚合平台", "https://replicate.com/changelog", "page"),
    ("fal.ai blog RSS", "A官方·聚合平台", "https://blog.fal.ai/rss/", "feed"),
    ("Beam blog", "A官方·聚合平台", "https://www.beam.cloud/blog", "page"),
    ("BentoML releases", "A官方·聚合平台", "https://github.com/bentoml/BentoML/releases.atom", "feed"),
    # 开发工具/编程Agent (免费额度常随版本发)
    ("OpenCode changelog", "A官方·开发工具", "https://opencode.ai/changelog", "page"),
    ("Augment blog RSS", "A官方·开发工具", "https://www.augmentcode.com/blog/rss.xml", "feed"),
    ("Ollama blog RSS", "A官方·开发工具", "https://ollama.com/blog/rss.xml", "feed"),
    ("LM Studio changelog", "A官方·开发工具", "https://lmstudio.ai/changelog", "page"),
    ("Bun RSS", "A官方·开发工具", "https://bun.sh/rss.xml", "feed"),
    # 海外云/GPU小厂
    ("Koyeb changelog", "A官方·云厂商", "https://www.koyeb.com/changelog", "page"),
    ("Northflank changelog", "A官方·云厂商", "https://northflank.com/changelog", "page"),
    ("Lambda blog RSS", "A官方·云厂商", "https://lambda.com/blog/rss.xml", "feed"),
    ("Lightning AI blog", "A官方·云厂商", "https://lightning.ai/blog", "page"),
    ("Paperspace blog RSS", "A官方·云厂商", "https://blog.paperspace.com/rss/", "feed"),
]

def extract_page(body, url):
    raw = body.decode("utf-8", "ignore")
    txt = re.sub(r"<script.*?</script>|<style.*?</style>", " ", raw, flags=re.S|re.I)
    txt = re.sub(r"\s+", " ", re.sub("<[^>]+>", " ", txt))
    out, seen = [], set()
    for kw in STRONG + ["免费", "优惠", "活动", "试用", "free"]:
        for m in re.finditer(re.escape(kw), txt, re.I):
            snip = txt[max(0, m.start()-60):m.start()+80].strip()
            if snip and snip not in seen:
                seen.add(snip); out.append({"title": snip[:200], "url": url})
            if len(out) >= 8: return out
    if out: return out
    # JS 渲染站的活动文案常埋在 script 的 i18n/JSON 里 (如玻尔), 静态正文抓不到。
    # 回退扫原始文本, 只取带中文上下文的强短语, 避开 CSS/键名噪音。
    raw_txt = re.sub(r"\s+", " ", raw.replace("\\u003c", "<").replace("\\u003e", ">"))
    for kw in ["免费领取", "免费额度", "新用户赠送", "限时免费", "免费试用", "赠送", "0元", "免费"]:
        for m in re.finditer(re.escape(kw), raw_txt):
            snip = raw_txt[max(0, m.start()-50):m.start()+70].strip()
            if len(re.findall(r"[\u4e00-\u9fff]", snip)) < 8: continue
            if snip and snip not in seen:
                seen.add(snip); out.append({"title": snip[:200], "url": url})
            if len(out) >= 8: return out
    return out

SOURCES += [
    # ---- 2026-12-19 freebie-radar 对照补源 (139 SEEDS 逐项对照, 只加与 AI 羊毛相关且云端免登录实测通的) ----
    # 社区线报: V2EX 此前只有热榜/分享/分享创造, 漏了最对症的免费/优惠/推广节点
    ("V2EX免费赠送节点", "B社区", "https://www.v2ex.com/api/topics/show.json?node_name=free", "v2ex"),
    ("V2EX优惠信息节点", "B社区", "https://www.v2ex.com/api/topics/show.json?node_name=deals", "v2ex"),
    ("V2EX推广注册送节点", "B社区", "https://www.v2ex.com/api/topics/show.json?node_name=promotions", "v2ex"),
    ("V2EX云计算节点", "B社区", "https://www.v2ex.com/api/topics/show.json?node_name=cloud", "v2ex"),
    ("NodeSeek福利情报RSS", "B社区", "https://rss.nodeseek.com/", "feed"),
    ("NodeLoc中文羊毛RSS", "B社区", "https://www.nodeloc.com/latest.rss", "feed"),
    # 额度变更流: freebie-radar 引的 free-llm-intel, 报官方免费政策当天改了什么 (链接带锚点, 去重见 cand_key)
    ("LLM免费额度变更流", "C聚合·额度变更", "https://free-llm-intel.aishort.top/feeds/llm-intel-changes.xml", "feed10"),
    ("aimodeldb AI前沿", "C聚合", "https://aimodeldb.com/zh/news/rss.xml", "feed10"),
    ("小众软件论坛发现", "B社区", "https://meta.appinn.net/c/faxian/10.rss", "feed10"),
    ("小众软件Appinn", "C聚合", "https://www.appinn.com/feed/", "feed10"),
    # 主机圈: 只加一手 offers + 一家中文促销聚合, 其余 VPS 博客多为联盟推广文不加
    ("LowEndTalk offers", "B社区·主机", "https://lowendtalk.com/categories/offers/feed.rss", "feed10"),
    ("VPSGO主机促销", "C聚合·主机", "https://www.vpsgo.com/feed", "feed10"),
    # Telegram 公开频道预览页免登录可抓 (t.me/s/), 专用解析器取每条消息链接去重
    ("TG在花频道", "B社区·TG", "https://t.me/s/zaihuapd", "telegram"),
    ("TG小众软件频道", "B社区·TG", "https://t.me/s/appinnfeed", "telegram"),
    # OpenRouter 免费模型: 此前只有定价页哨兵+blog, API 能直接报新上 :free 模型
    ("OpenRouter免费模型API", "A官方·聚合API", "https://openrouter.ai/api/v1/models", "openrouter_free"),
    ("public-apis commits", "C聚合·清单", "https://github.com/public-apis/public-apis/commits.atom", "feed10"),
    ("awesome-ai-tools commits", "C聚合·清单", "https://github.com/mahseema/awesome-ai-tools/commits.atom", "feed10"),
]

CAT_KW = ["黑客松","hackathon","大赛","比赛","奖金","prize","创业","startup","扶持","accelerator","孵化",
          "赏金","bounty","grant","资助","政策","通知","征求意见","人工智能","生成式","备案","合规",
          "开源","sponsor","接单","freelance","competition","challenge","jam","新模型","模型发布",
          "奖励","earn","变现","免费","free","credits","优惠","活动"]
def extract_page_cat(body, url):
    """2026-12-31 七类新源专用: 类别词优先 (政策/比赛页先抓对症片段, 不是先被 free 填满), 最多 3 条防存量刷屏。"""
    raw = body.decode("utf-8", "ignore")
    txt = re.sub(r"<script.*?</script>|<style.*?</style>", " ", raw, flags=re.S|re.I)
    txt = re.sub(r"\s+", " ", re.sub("<[^>]+>", " ", txt))
    out, seen = [], set()
    for kw in CAT_KW:
        for m in re.finditer(re.escape(kw), txt, re.I):
            snip = txt[max(0, m.start()-60):m.start()+80].strip()
            if snip and snip not in seen:
                seen.add(snip); out.append({"title": snip[:200], "url": url})
            if len(out) >= 3: return out
    return out

def extract(kind, body, url=""):
    try:
        if kind == "feed": return parse_feed(body)
        if kind == "feed10": return parse_feed(body)[:10]  # SEO型博客只看最新10条, 防存量刷屏
        if kind == "page": return extract_page(body, url)
        if kind == "page3": return extract_page_cat(body, url)
        if kind == "telegram":
            # t.me/s/<channel> 公开预览: 每条消息 data-post="channel/id", 正文在 tgme_widget_message_text
            raw = body.decode("utf-8", "ignore")
            out = []
            for post, text in re.findall(
                    r'data-post="([^"]+)".*?tgme_widget_message_text[^>]*>(.*?)</div>', raw, re.S):
                t = re.sub(r"\s+", " ", re.sub("<[^>]+>", " ", text)).strip()
                if t:
                    out.append({"title": t[:200], "url": "https://t.me/" + post})
            return out[-20:]
        d = json.loads(body)
        if kind == "hf_papers":
            return [{"title": x["paper"]["title"][:200], "url": "https://huggingface.co/papers/"+x["paper"]["id"]} for x in d[:15]]
        if kind == "gh_repos":
            return [{"title": f"{x['full_name']} ★{x['stargazers_count']} {x.get('description') or ''}"[:200],
                     "url": x["html_url"]} for x in d.get("items", [])]
        if kind == "hn":
            return [{"title": h["title"][:200], "url": h.get("url") or f"https://news.ycombinator.com/item?id={h['objectID']}"}
                    for h in d.get("hits", [])]
        if kind == "openrouter_free":
            free = [x for x in d.get("data", []) if x.get("id", "").endswith(":free")]
            free.sort(key=lambda x: -x.get("created", 0))
            return [{"title": f"OpenRouter免费模型 {x['id']} {x.get('name','')}"[:200],
                     "url": "https://openrouter.ai/models/" + x["id"]} for x in free[:20]]
        if kind == "v2ex":
            return [{"title": x["title"][:200], "url": x["url"]} for x in d[:20]]
        if kind == "taofai":
            # 中文免费清单: 只取近3天新增的 vps/gpu/api 条目, 靠 seen 去重报新增; 线索须回官网核验
            cutoff = (datetime.now(timezone(timedelta(hours=8))) - timedelta(days=3)).strftime("%Y-%m-%d")
            return [{"title": f"{r['name']} 免费 {r.get('quota','')} {r.get('condition','')}"[:200],
                     "url": r.get("url") or r.get("sourceUrl","")}
                    for r in d.get("resources", [])
                    if r.get("category") in ("vps","gpu","api") and r.get("date","") >= cutoff][:50]
        if kind == "uneed":
            return [{"title": f"{x['name']} {x.get('pricing','')} {x.get('description','')}"[:200],
                     "url": x.get("uneed_url") or x.get("url","")} for x in d.get("launches", [])]
        if kind == "bilibili":
            if d.get("code") != 0: return [{"title": f"[API code={d.get('code')} {d.get('message','')}]", "url": ""}]
            out=[]
            for grp in d["data"]["result"]:
                for x in grp.get("data",[]):
                    if x.get("title"): out.append({"title": re.sub("<[^>]+>","",x["title"])[:200],
                        "url": x.get("arcurl") or ("https://www.bilibili.com/video/"+x.get("bvid",""))})
            return out[:20]
    except Exception as e:
        return [{"title": f"[parse error {e}]", "url": ""}]
    return []

# 2026-12-20 噪声复盘: 注册机/刷量/卖号是用户已排除的红线玩法, NSFW 仓库与牧羊人无关, 直接屏蔽不进候选
BLOCK = re.compile(r"注册机|刷\s*(token|词元)|批量注册|nsfw|uncensored|【出】|原邮.{0,6}号|卖号|出售.{0,4}(账号|号)", re.I)

def score(item, layer, source=""):
    t = item["title"].lower()
    if BLOCK.search(t): return None
    # data-free / text-free 这类复合词里的 free 不是免费信号 (HF 论文曾因此误报 20 分)
    t = re.sub(r"\b\w+-free\b", "", t)
    hits = [k for k in KEYWORDS if k.lower() in t]
    strong = [k for k in STRONG if k.lower() in t]
    if not hits: return None
    if not strong and not any(k in t for k in ["free","免费","优惠","discount","giveaway","试用","限时","首发"]):
        return None  # launch/beta 单独命中不算羊毛线索
    value = 1 + min(4, len(strong)*2 + (1 if "free" in t or "免费" in t else 0))
    timeliness = 4 if any(k in t for k in ["限时","launch","首发","beta","waitlist"]) else 3
    barrier = 5 if "no credit card" in t else 3
    credibility = 5 if layer.startswith(("A","B比赛","C赚钱","D新模型","E创业","F开源","G政策")) else 3 if layer.startswith("B") else 2
    risk = 4
    novelty = 4 if any(k in t for k in ["launch","首发","new","beta"]) else 3
    dims = {"价值":value,"时效":timeliness,"门槛":barrier,"可信度":credibility,"风险":risk,"新颖度":novelty}
    total = sum(dims.values())
    # 无强信号时封顶清单档: A 层可信度 5 分会让任何带 free 的标题自动到 20 成稿线
    # (OpenRouter :free 存量模型、GitHub/PH 泛 free 条目曾整批误报); 厂商官方层除外,
    # 官方 changelog 写 free 本身就是信号。OpenRouter 免费模型是存量清单, 同样封顶,
    # 真新增的 :free 模型靠 seen 去重以清单档露出即可。
    official = layer.startswith(("A官方","B比赛","C赚钱","D新模型","E创业","F开源","G政策")) or layer == "A一手官方"
    if (not strong and not official) or source == "OpenRouter免费模型API":
        total = min(total, 17)
    return {"hits": hits, "dims": dims, "total": total}

def extra_keys(c):
    """URL 之外的去重键: 归一化标题 (同稿换链接重发) + B站刷屏系列指纹 (【标签】+规格)。"""
    keys = []
    norm = re.sub(r"[\W_]+", "", c.get("title","").lower())[:60]
    if len(norm) >= 12: keys.append("title:" + norm)
    if "bilibili.com" in (c.get("url") or ""):
        tag = re.findall(r"【([^】]+)】", c.get("title",""))
        spec = re.findall(r"\d+核\d+[gG]", c.get("title",""))
        if tag and spec: keys.append("bili-fp:" + tag[0] + "|" + spec[0].lower())
    return keys

def cand_key(c):
    url = (c.get("url") or "").strip().lower().rstrip("/")
    if "#" in url:
        # 锚点聚合链接 (如 free-llm-intel 按厂商聚合): 同锚点多次变化靠标题区分, 否则只报第一次
        return url + "|" + c.get("title","").strip().lower()[:80]
    return url or (c.get("source","") + "|" + c.get("title","").strip().lower())

def load_seen(outdir):
    p = outdir / "seen.json"
    seen = {}
    if p.exists():
        try: seen = json.loads(p.read_text(encoding="utf-8"))
        except Exception: seen = {}
    # 用已有扫描结果播种 URL 键 + 标题/系列指纹键, 避免已报过的候选换链接再推一遍
    for f in sorted(outdir.glob("scan-*.json")):
        try:
            stamp = f.stem[5:13]  # scan-YYYYMMDD-HHMM -> 日期, 供 60 天修剪
            when = f"{stamp[:4]}-{stamp[4:6]}-{stamp[6:8]}" if len(stamp) == 8 else "2026-01-01"
            for c in json.loads(f.read_text(encoding="utf-8")).get("candidates", []):
                seen.setdefault(cand_key(c), when)
                for k in extra_keys(c): seen.setdefault(k, when)
        except Exception: pass
    return seen

SOURCES += [
    # ---- 2026-12-24 用户转发漏检补源: 聚合渠道小厂 + 创业计划页 ----
    ("MegaSeek定价", "A官方·聚合API", "https://megaseek.dev/pricing", "page"),
    ("Grok创业计划", "A官方·计划页", "https://x.ai/startups", "page"),
    ("xAI新闻", "A官方", "https://x.ai/news", "page"),
]

SOURCES += [
    # ---- 2026-12-31 源审计补源: 七类中 B比赛/C赚钱/D新模型/E创业扶持/F开源变现/G政策 此前近乎空白 ----
    # 99 候选逐个实测 (状态码+可提取条数), 只保留通的 71 个; 失败清单见 source-audit-20261231.md
    # page3 = 类别关键词优先提取、每源最多 3 片段, 防政策/活动页存量刷屏; 线索须回官网核验
    # B比赛
    ('MLH活动', 'B比赛', 'https://mlh.io/seasons/2026/events', 'page3'),
    ('Devfolio黑客松', 'B比赛', 'https://devfolio.co/hackathons', 'page3'),
    ('HackerEarth挑战', 'B比赛', 'https://www.hackerearth.com/challenges/', 'page3'),
    ('DoraHacks', 'B比赛', 'https://dorahacks.io/hackathon', 'page3'),
    ('ETHGlobal活动', 'B比赛', 'https://ethglobal.com/events', 'page3'),
    ('天池竞赛', 'B比赛', 'https://tianchi.aliyun.com/competition', 'page3'),
    ('讯飞AI开发者大赛', 'B比赛', 'https://challenge.xfyun.cn/', 'page3'),
    ('HackerRank挑战', 'B比赛', 'https://www.hackerrank.com/contests', 'page3'),
    ('Devpost blog', 'B比赛', 'https://info.devpost.com/blog', 'page3'),
    ('MLH blog', 'B比赛', 'https://news.mlh.io/', 'page3'),
    ('AngelHack', 'B比赛', 'https://angelhack.com/', 'page3'),
    # C赚钱
    ('Freelancer blog', 'C赚钱', 'https://www.freelancer.com/community/articles', 'page3'),
    ('Contra', 'C赚钱', 'https://contra.com/', 'page3'),
    ('Superteam Earn', 'C赚钱', 'https://earn.superteam.fun/', 'page3'),
    ('Apify blog RSS', 'C赚钱', 'https://blog.apify.com/feed/', 'feed10'),
    ('WeWorkRemotely RSS', 'C赚钱', 'https://weworkremotely.com/categories/remote-programming-jobs.rss', 'feed10'),
    # 电鸭社区 2026-12-31 首测通、正式提取 items=0, 按通的才留剔除
    ('程序员客栈', 'C赚钱', 'https://www.proginn.com/', 'page3'),
    ('开源众包OSChina', 'C赚钱', 'https://zb.oschina.net/', 'page3'),
    ('LemonSqueezy blog', 'C赚钱', 'https://www.lemonsqueezy.com/blog', 'page3'),
    ('Polar', 'C赚钱', 'https://polar.sh/', 'page3'),
    # D新模型
    ('Anthropic news', 'D新模型', 'https://www.anthropic.com/news', 'page3'),
    ('Qwen blog', 'D新模型', 'https://qwenlm.github.io/blog/', 'page3'),
    ('DeepSeek GitHub', 'D新模型', 'https://github.com/deepseek-ai/DeepSeek-V3/releases.atom', 'feed10'),
    ('字节Seed', 'D新模型', 'https://seed.bytedance.com/', 'page3'),
    ('Moonshot官网', 'D新模型', 'https://www.moonshot.cn/', 'page3'),
    ('MiniMax官网', 'D新模型', 'https://www.minimaxi.com/', 'page3'),
    ('Ollama模型库', 'D新模型', 'https://ollama.com/library', 'page3'),
    ('LMArena blog', 'D新模型', 'https://lmarena.ai/blog', 'page3'),
    # E创业扶持
    ('AWS Activate', 'E创业扶持', 'https://aws.amazon.com/activate/', 'page3'),
    ('Google for Startups Cloud', 'E创业扶持', 'https://cloud.google.com/startup', 'page3'),
    ('Microsoft for Startups', 'E创业扶持', 'https://www.microsoft.com/en-us/startups', 'page3'),
    ('NVIDIA Inception', 'E创业扶持', 'https://www.nvidia.com/en-us/startups/', 'page3'),
    ('Vercel startups', 'E创业扶持', 'https://vercel.com/startups', 'page3'),
    ('Anthropic startups', 'E创业扶持', 'https://www.anthropic.com/startups', 'page3'),
    ('Notion startups', 'E创业扶持', 'https://www.notion.com/startups', 'page3'),
    ('HubSpot startups', 'E创业扶持', 'https://www.hubspot.com/startups', 'page3'),
    ('Stripe Atlas', 'E创业扶持', 'https://stripe.com/atlas', 'page3'),
    ('YC blog RSS', 'E创业扶持', 'https://www.ycombinator.com/blog/rss/', 'feed10'),
    ('Techstars blog', 'E创业扶持', 'https://www.techstars.com/blog', 'page3'),
    ('华为云创业扶持', 'E创业扶持', 'https://activity.huaweicloud.com/startup.html', 'page3'),
    ('Perplexity startups', 'E创业扶持', 'https://www.perplexity.ai/startups', 'page3'),
    ('Supabase startups', 'E创业扶持', 'https://supabase.com/startups', 'page3'),
    ('DigitalOcean Hatch', 'E创业扶持', 'https://www.digitalocean.com/hatch', 'page3'),
    ('MongoDB startups', 'E创业扶持', 'https://www.mongodb.com/startups', 'page3'),
    # F开源变现
    ('GitHub Sponsors', 'F开源变现', 'https://github.com/sponsors', 'page3'),
    ('Open Collective blog RSS', 'F开源变现', 'https://blog.opencollective.com/feed/', 'feed10'),
    ('Algora', 'F开源变现', 'https://algora.io/', 'page3'),
    ('Sovereign Tech Fund', 'F开源变现', 'https://www.sovereign.tech/', 'page3'),
    ('NLnet', 'F开源变现', 'https://nlnet.nl/', 'page3'),
    ('OpenSSF blog RSS', 'F开源变现', 'https://openssf.org/feed/', 'feed10'),
    ('GSoC', 'F开源变现', 'https://developers.google.com/open-source/gsoc', 'page3'),
    ('Outreachy', 'F开源变现', 'https://www.outreachy.org/', 'page3'),
    ('Hacktoberfest', 'F开源变现', 'https://hacktoberfest.com/', 'page3'),
    ('Liberapay', 'F开源变现', 'https://liberapay.com/', 'page3'),
    ('腾讯开源', 'F开源变现', 'https://opensource.tencent.com/', 'page3'),
    ('OSChina资讯RSS', 'F开源变现', 'https://www.oschina.net/news/rss', 'feed10'),
    ('GitHub Accelerator', 'F开源变现', 'https://accelerator.github.com/', 'page3'),
    # G政策
    ('网信办', 'G政策', 'https://www.cac.gov.cn/', 'page3'),
    ('工信部', 'G政策', 'https://www.miit.gov.cn/', 'page3'),
    ('发改委', 'G政策', 'https://www.ndrc.gov.cn/', 'page3'),
    ('市场监管总局', 'G政策', 'https://www.samr.gov.cn/', 'page3'),
    ('中国政府网政策', 'G政策', 'https://www.gov.cn/zhengce/', 'page3'),
    ('国家版权局', 'G政策', 'https://www.ncac.gov.cn/', 'page3'),
    ('EU AI Act', 'G政策', 'https://artificialintelligenceact.eu/', 'page3'),
    # G政策·平台规则
    ('Apple开发者新闻RSS', 'G政策·平台规则', 'https://developer.apple.com/news/rss/news.rss', 'feed10'),
    ('抖音开放平台', 'G政策·平台规则', 'https://developer.open-douyin.com/', 'page3'),
    ('YouTube blog RSS', 'G政策·平台规则', 'https://blog.youtube/rss/', 'feed10'),
    ('Meta newsroom RSS', 'G政策·平台规则', 'https://about.fb.com/news/feed/', 'feed10'),
    # G政策
    ('上海市经信委', 'G政策', 'https://sheitc.sh.gov.cn/', 'page3'),
    ('北京市经信局', 'G政策', 'https://jxj.beijing.gov.cn/', 'page3'),
    # 竞品线索源 (2026-12-31 实测 200; robots 未禁 RSS, /api/ 被禁不抓): 只作线索, 须回官网核验, 不当证据
    ("竞品AI技术网优惠RSS", "C聚合·竞品线索", "https://ai.jishu5.com/deals/rss.xml", "feed10"),
    ("竞品AI技术网资讯RSS", "C聚合·竞品线索", "https://ai.jishu5.com/news/rss.xml", "feed10"),
    # xAI 新闻/创业页 403 的替代哨兵 (实测 200)
    ("xAI开发者文档", "D新模型", "https://docs.x.ai/", "page3"),
]

def main():
    outdir = Path(sys.argv[sys.argv.index("--out")+1]) if "--out" in sys.argv else Path(__file__).parent
    now = datetime.now(timezone(timedelta(hours=8)))
    seen = load_seen(outdir)
    results, candidates = [], []
    # 并发抓取 (源多后串行需 ~8 分钟; 8 并发低频仍友好, 每源每日仅 1 次)
    import concurrent.futures as _cf
    with _cf.ThreadPoolExecutor(8) as _ex:
        _fetched = list(_ex.map(lambda s: fetch(s[2]), SOURCES))
    for (name, layer, url, kind), (status, body, ms) in zip(SOURCES, _fetched):
        items = extract(kind, body, url) if status == 200 else []
        ok = status == 200 and len(items) > 0 and not (len(items) == 1 and items[0]["title"].startswith("["))  # 单条[parse error]才算失败, [推广]类标题是正常条目
        results.append({"source": name, "layer": layer, "url": url, "status": status,
                        "ms": ms, "items": len(items), "ok": ok,
                        "sample": [i["title"] for i in items[:3]]})
        print(f"{'OK ' if ok else 'FAIL'} {name}: HTTP {status} {ms}ms items={len(items)}")
        for it in items:
            s = score(it, layer, name)
            if s and s["total"] >= 14:
                candidates.append({"source": name, "layer": layer, **it, **s})
    candidates.sort(key=lambda c: -c["total"])
    fresh, dup = [], 0
    for c in candidates:
        keys = [cand_key(c)] + extra_keys(c)
        if any(k in seen for k in keys): dup += 1
        else:
            fresh.append(c)
            for k in keys: seen[k] = now.isoformat()
    # 只保留最近 60 天的已见记录, 防止 seen.json 无限膨胀
    cutoff = (now - timedelta(days=60)).isoformat()
    seen = {k: v for k, v in seen.items() if not (len(v) > 10 and v < cutoff)}
    (outdir / "seen.json").write_text(json.dumps(seen, ensure_ascii=False, indent=0), encoding="utf-8")
    candidates = fresh
    stamp = now.strftime("%Y%m%d-%H%M")
    md = [f"# 扫描候选清单 {now:%Y-%m-%d %H:%M} CST\n",
          "## 源实测\n| 源 | 层 | HTTP | 延迟 | 条数 | 状态 |", "|---|---|---|---|---|---|"]
    for r in results:
        md.append(f"| {r['source']} | {r['layer']} | {r['status']} | {r['ms']}ms | {r['items']} | {'✅' if r['ok'] else '❌'} |")
    md += [f"\n## 新增候选（≥20 成稿 / 14-19 清单；已去重跳过 {dup} 条旧候选）\n"]
    for c in candidates:
        tag = "🟢成稿" if c["total"] >= 20 else "🟡清单"
        md.append(f"- {tag} **{c['total']}/30** [{c['title']}]({c['url']}) — {c['source']} · 命中 {','.join(c['hits'])} · {c['dims']}")
    if not candidates: md.append("- 本轮无新增候选")
    md.append("\n> 评分是关键词启发式初筛，发布前必须人工核验官方条款。")
    (outdir / f"scan-{stamp}.md").write_text("\n".join(md), encoding="utf-8")
    (outdir / f"scan-{stamp}.json").write_text(
        json.dumps({"time": now.isoformat(), "sources": results, "candidates": candidates,
                    "duplicates_skipped": dup},
                   ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\nnew_candidates={len(candidates)} duplicates_skipped={dup} -> scan-{stamp}.md")

if __name__ == "__main__":
    main()

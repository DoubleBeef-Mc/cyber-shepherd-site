// 赛博牧羊人汇总站后端：零依赖 Node 服务
// 静态页 + API（条目/标签/注册/邮箱验证/收藏/评论点赞回复/投稿/后台管理/贡献榜/站内动态），SQLite 存数据。
// 环境变量：PORT、DB_PATH（卷路径，如 /data/app.db）、ADMIN_EMAIL、RESEND_API_KEY + MAIL_FROM。
// 没配发信密钥时：非 production 打日志走测试模式并强制验证；production 验证暂缓，
// 配好 RESEND_API_KEY + MAIL_FROM 后验证自动恢复强制。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { DatabaseSync } = require('node:sqlite');

const PORT = process.env.PORT || 3000;
const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'data.db');
const ADMIN_EMAIL = (process.env.ADMIN_EMAIL || '').toLowerCase();
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const MAIL_FROM = process.env.MAIL_FROM || '';
const RESEND_API_URL = process.env.RESEND_API_URL || 'https://api.resend.com/emails';
const IS_PROD = process.env.NODE_ENV === 'production';
const MAIL_CONFIGURED = !!(RESEND_API_KEY && MAIL_FROM);
const VERIFY_ENFORCED = MAIL_CONFIGURED || !IS_PROD;
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DatabaseSync(DB_PATH);
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL, created INTEGER NOT NULL, verified INTEGER NOT NULL DEFAULT 0, nickname TEXT NOT NULL DEFAULT '');
CREATE TABLE IF NOT EXISTS sessions(token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL, expires INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS favorites(user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(user_id, entry_id));
CREATE TABLE IF NOT EXISTS comments(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, entry_id TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL, parent_id INTEGER);
CREATE TABLE IF NOT EXISTS submissions(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, title TEXT NOT NULL, url TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending', created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS email_codes(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, purpose TEXT NOT NULL, code_hash TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, used INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS entries(slug TEXT PRIMARY KEY, title TEXT NOT NULL, deck TEXT NOT NULL DEFAULT '', facts TEXT NOT NULL DEFAULT '[]', pit TEXT NOT NULL DEFAULT '', pit_label TEXT NOT NULL DEFAULT '坑', src TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'open', deadline TEXT NOT NULL DEFAULT '', deadline_type TEXT NOT NULL DEFAULT '', verified TEXT NOT NULL DEFAULT '', types TEXT NOT NULL DEFAULT '[]', gates TEXT NOT NULL DEFAULT '[]', usage TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0, published INTEGER NOT NULL DEFAULT 1, contributor_id INTEGER, created INTEGER NOT NULL, updated INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS comment_likes(comment_id INTEGER NOT NULL, user_id INTEGER NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(comment_id, user_id));
`);
// 旧库迁移
function ensureCol(table, col, ddl) {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
  if (!cols.includes(col)) db.exec(ddl);
}
const hadVerified = db.prepare("PRAGMA table_info(users)").all().map(c => c.name).includes('verified');
ensureCol('users', 'verified', 'ALTER TABLE users ADD COLUMN verified INTEGER NOT NULL DEFAULT 0');
if (!hadVerified) db.exec('UPDATE users SET verified=1'); // 迁移前账号视为已验证，不追溯锁人
ensureCol('users', 'nickname', "ALTER TABLE users ADD COLUMN nickname TEXT NOT NULL DEFAULT ''");
ensureCol('comments', 'parent_id', 'ALTER TABLE comments ADD COLUMN parent_id INTEGER');

// ---- 条目种子（原写死 HTML 的 21 条，首次启动导入数据库，之后以后台编辑为准）----
const SEED = [{"slug": "tokenhub", "title": "腾讯云 TokenHub：每个模型送 100 万 Token", "deck": "语言模型和多模态模型每个各送 100 万，领完能用一整年。", "facts": [["额度", "每模型 100 万 Token，分开算不能合并"], ["门槛", "腾讯云账号，控制台模型广场领取"], ["截止", "2026 年 12 月 31 日前领取，有效期一年"]], "pit": "领取时官方文档写会冻结一部分账户余额，国内站金额以控制台提示为准。按量计费默认不开，别顺手开通。", "pitLabel": "坑", "src": "核验 2026-12-17，实测领取成功，额度领取后一年有效。官方：腾讯云文档", "url": "https://www.tencentcloud.com/document/product/1300/80423", "status": "open", "deadline": "2026-12-31", "deadlineType": "claim", "verified": "2026-12-17", "types": ["Token额度"], "gates": ["限时", "需余额冻结"], "usage": "有API Key", "sort": 0}, {"slug": "qiniu-conatus", "title": "七牛云 Conatus：每天 1 亿 Token", "deck": "实名就能用，每天刷新，用完就停、不扣钱。", "facts": [["额度", "每天 1 亿 Token，不结转"], ["门槛", "实名认证，不用绑卡"], ["截止", "2026 年 12 月 31 日"]], "pit": "升到每天 10 亿要单笔充值满 100 元，别为升档充钱。融合模型内部构成官方没公开。", "pitLabel": "坑", "src": "核验 2026-12-15。官方：qiniu.com 活动页", "url": "https://www.qiniu.com/ai/free-models/conatus-2026", "status": "open", "deadline": "2026-12-31", "deadlineType": "", "verified": "2026-12-15", "types": ["Token额度"], "gates": ["需实名", "免绑卡", "限时"], "usage": "有API Key", "sort": 1}, {"slug": "zcode", "title": "智谱 ZCode：周末送 1 亿 GLM-5.4 Token", "deck": "Weekend Build 活动，两批合计每账号限领一次，只能在 ZCode 客户端里花。", "facts": [["额度", "1 亿 GLM-5.4 Token，客户端内使用"], ["门槛", "装 ZCode 应用内领取，提供方切 Start Plan"], ["过期", "2026 年 12 月 21 日 09:00 清零"]], "pit": "不是 API 额度，拿不到 Key 带走用。两批合计限领一次，领过就别再蹲第二批。过期作废，先想好拿它写什么。", "pitLabel": "坑", "src": "核验 2026-12-19，实测确认；规则据 ZCode 官方公告。官方：zcode.z.ai", "url": "https://zcode.z.ai/cn", "status": "expired", "deadline": "2026-12-21", "deadlineType": "", "verified": "2026-12-19", "types": ["编程工具"], "gates": ["限时"], "usage": "仅客户端内", "sort": 2}, {"slug": "ant-maas", "title": "蚂蚁 MaaS：注册最高 5000 积分", "deck": "邀请注册、免费版、支付宝 AI 福利社三处凑满 5000 积分。", "facts": [["额度", "邀请 2000 + 免费版 1000 + AI 福利社 2000 积分"], ["门槛", "注册账号；不用邀请链接少 2000"], ["入口", "官网定价页选免费版再领 1000"]], "pit": "默认 Key 删不掉，积分归零后可能转扣费。Key 千万别发给任何人，也别贴进截图。创建 Key 时选 TokenPlan 预付费。", "pitLabel": "坑", "src": "核验 2026-12-19，实测确认。官方：maas.antdigital.com", "url": "https://maas.antdigital.com/pricing", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-19", "types": ["Token额度"], "gates": ["需邀请", "新人专属", "免绑卡"], "usage": "有API Key", "sort": 3}, {"slug": "freebuff", "title": "freebuff：免费 DeepSeek，每天固定额度", "deck": "手机电脑都能打开用，每天给固定免费额度，带广告。", "facts": [["额度", "每天固定免费额度，刷新"], ["门槛", "打开官网使用，不用绑卡"], ["模型", "DeepSeek V4.1 Flash 1214（平台标注）"]], "pit": "疑似量化版本，聪明程度打折，重要活儿别全押它。有广告，介意的人绕开。", "pitLabel": "坑", "src": "核验 2026-12-19，实测确认。官方：freebuff.com", "url": "https://freebuff.com/", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-19", "types": ["Token额度"], "gates": ["免绑卡"], "usage": "网页直接用", "sort": 4}, {"slug": "qiniu-newuser", "title": "七牛云新用户包：「最高 2000 万」实际多少", "deck": "控制台写最高可得 2000 万 Token，拆开看个人用户拿不到大头。", "facts": [["额度", "注册 300 万；体验 2 款模型 +300 万；个人实名 +200 万；企业实名 +1200 万"], ["门槛", "个人实名那 200 万要加企业微信领取"], ["有效期", "官方首页未标注，以控制台资源包为准"]], "pit": "2000 万里 1200 万要企业认证，个人拼满约 800 万。和 Conatus 每天 1 亿是两套独立额度，别混。", "pitLabel": "坑", "src": "核验 2026-12-17，控制台实测，注册 300 万到账。官方：qiniu.com", "url": "https://www.qiniu.com", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-17", "types": ["Token额度"], "gates": ["新人专属", "需实名"], "usage": "有API Key", "sort": 5}, {"slug": "bailian", "title": "阿里云百炼：每个模型送 100 万 Token", "deck": "68 个模型各送 100 万，实名登录控制台自动开通，90 天有效。", "facts": [["额度", "每模型 100 万 Token，分开算不能合并"], ["门槛", "实名认证，地域选华北 2（北京）"], ["有效期", "开通起 90 天，到期作废；同一实名主体重注册领不到第二份"]], "pit": "登录控制台就自动开通倒计时，没准备好别先进。「用完即停」默认关、逐个模型开关，开通后批量打开，防用完自动按量扣费。", "pitLabel": "坑", "src": "核验 2026-12-17，控制台实测：68 个模型有额度。官方：阿里云帮助中心", "url": "https://help.aliyun.com/zh/model-studio/new-free-quota", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-17", "types": ["Token额度"], "gates": ["需实名", "新人专属", "免绑卡"], "usage": "有API Key", "sort": 6}, {"slug": "modelscope-amd", "title": "魔搭 Notebook + AMD 开发者积分", "deck": "魔搭给 36 小时 24G 显存 GPU，AMD 中国站积分能换 Radeon Cloud，两套分开算。", "facts": [["额度", "魔搭 GPU 36 小时一次性；CPU 8 核 32G 长期"], ["积分", "AMD 新会员 100 分，1 分换 1 小时，每天最多换 20 分"], ["门槛", "魔搭绑阿里云中国站实名；AMD 开发者计划注册"]], "pit": "魔搭 GPU 按开机时长烧，关浏览器不等于关机。AMD 积分不换不过期，换出的券有期限，没训练任务别提前换。", "pitLabel": "坑", "src": "核验 2026-12-18，实测确认 GPU 36 小时满额。官方：modelscope.cn", "url": "https://modelscope.cn/my/mynotebook", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-18", "types": ["GPU算力"], "gates": ["需实名"], "usage": "网页直接用", "sort": 7}, {"slug": "kaggle", "title": "Kaggle：免费双卡 GPU，每周 30 小时", "deck": "两张 T4 显卡，每周 30 小时，够微调 7B 模型。另有 AI Models 每月 100 美元评测额度。", "facts": [["额度", "每周约 30 GPU 小时，单次最长 12 小时"], ["门槛", "手机号验证，不用绑卡"], ["规格", "2×T4 16GB；TPU 每周约 20 小时"]], "pit": "T4 只支持 FP16 不支持 BF16，训练记得存检查点，12 小时到点就断。AI Models 额度只能在 Benchmarks 里用，不是通用 API。", "pitLabel": "坑", "src": "核验 2026-12-18，官方文档与额度页核验。官方：kaggle.com/docs", "url": "https://www.kaggle.com/docs/efficient-gpu-usage", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-18", "types": ["GPU算力", "模型训练"], "gates": ["需手机号", "免绑卡"], "usage": "网页直接用", "sort": 8}, {"slug": "freesolo", "title": "Freesolo Gym：一次免费模型训练", "deck": "把任务交给它的训练 agent，帮你训一个 Qwen 小模型，原价 75 美元一次。", "facts": [["额度", "每组织 1 次免费训练"], ["门槛", "绑卡解锁免费次，自动充值默认关"], ["规格", "Qwen 0.8B 到 9B 档"]], "pit": "官方文档写有 60 美元启动金，控制台里没有领取入口，实测领不到。训完部署按 token 另收费。没有明确训练任务用不上。", "pitLabel": "坑", "src": "核验 2026-12-17，实测绑卡后免费次解锁，启动金未到账。官方：docs.freesolo.co", "url": "https://docs.freesolo.co/platform", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-17", "types": ["模型训练"], "gates": ["需绑卡"], "usage": "网页直接用", "sort": 9}, {"slug": "modal", "title": "Modal：每月 30 美元算力，先卡在手机号", "deck": "官方每月送 30 美元计算额度能跑 GPU，但注册先过手机号验证这关。", "facts": [["额度", "每月 30 美元计算额度（官方定价）"], ["门槛", "绑卡；手机号验证"], ["实测", "国内 177 号段被判无效，验证码没发出来"]], "pit": "没走到绑卡，国内卡过不过未知。真开成了先设 workspace budget 30、spend limit 0。模型 API 按 token 另收费，不在 30 美元额度内，别顺手试。", "pitLabel": "坑", "src": "核验 2026-12-17，实测注册卡在手机号验证。官方：modal.com/pricing", "url": "https://modal.com/pricing", "status": "pitfall", "deadline": "", "deadlineType": "", "verified": "2026-12-17", "types": ["GPU算力"], "gates": ["需绑卡", "需手机号"], "usage": "需自己部署", "sort": 10}, {"slug": "railway", "title": "Railway：每月 5 美元跑小网站", "deck": "部署平台，跑自己的网站、机器人、定时任务。免卡，每月白给 5 美元用量。", "facts": [["额度", "每月 5 美元，不结转；新账号先 30 天试用 5 美元"], ["门槛", "GitHub 登录，不用绑卡"], ["规格", "1 项目 3 服务，每服务 1 核 0.5GB"]], "pit": "普通服务没流量 5 到 10 分钟就睡，访客来了才醒。静态站走 CDN 不睡不吃额度，这个站就跑在它上面。", "pitLabel": "坑", "src": "核验 2026-12-17，实测注册部署。官方：railway.com/pricing", "url": "https://railway.com/pricing", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-17", "types": ["部署", "云主机"], "gates": ["免绑卡"], "usage": "需自己部署", "sort": 11}, {"slug": "instabox", "title": "InstaBox：免费领一台云电脑", "deck": "4 核 8G 的 Linux 云电脑，浏览器打开就能用。", "facts": [["额度", "1 台机器，20GB 硬盘，每月 100GB 流量"], ["门槛", "Google 登录，不用绑卡"], ["规格", "4 vCPU / 8 GiB"]], "pit": "闲置 30 分钟暂停，单次最长跑 2 到 8 小时，不能一直开着。当临时工作台行，当服务器不行。", "pitLabel": "坑", "src": "核验 2026-12-16，实测开通。官方：instabox.sh/pricing", "url": "https://instabox.sh/pricing", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-16", "types": ["云主机"], "gates": ["免绑卡"], "usage": "网页直接用", "sort": 12}, {"slug": "altare", "title": "Altare：4G 常开免费机，国内连不上", "deck": "官方 Always Free 4G 内存 1.25 核 15G 硬盘，闲置不睡眠，听着很美。", "facts": [["额度", "4GiB / 1.25 核 / 15GiB，1 台，不过期"], ["门槛", "装手机 App 验证一机一号，启动前绑 Discord"], ["实测", "新加坡机国内三网直连全超时，洛杉矶满规格无容量"]], "pit": "连不上是节点 IP 段抽奖，换区重试是唯一合规办法。条款禁止在它上面跑代理。已有云电脑的人别折腾。", "pitLabel": "坑", "src": "核验 2026-12-18，官方条款 + 第三方实测对照，未实测领取。官方：altare.gg/pricing", "url": "https://altare.gg/en/pricing", "status": "pitfall", "deadline": "", "deadlineType": "", "verified": "2026-12-18", "types": ["云主机"], "gates": ["需手机App验证", "需绑Discord", "免绑卡"], "usage": "需自己部署", "sort": 13}, {"slug": "weeny", "title": "weeny.cloud：免绑卡真 Linux，就是会睡", "deck": "先给 7 天 4GB，之后降免费档 1 核 1GB，带 root 和 SSH，数据持久。", "facts": [["额度", "免费档 1 vCPU / 1GB，每月 50GB 出站"], ["门槛", "免绑卡注册"], ["规格", "给 HTTPS 地址，公开应用带小徽标"]], "pit": "闲置 30 分钟就睡，访问才唤醒，定时任务和机器人保不住。常开和自定义域名要付费。放小网站行，当服务器不行。", "pitLabel": "坑", "src": "核验 2026-12-18，官方免费页与定价页，未实测领取。官方：weeny.cloud/free", "url": "https://weeny.cloud/free", "status": "pitfall", "deadline": "", "deadlineType": "", "verified": "2026-12-18", "types": ["云主机"], "gates": ["免绑卡"], "usage": "需自己部署", "sort": 14}, {"slug": "gcp-e2micro", "title": "谷歌云 e2-micro：永久免费，但公网 IP 照扣钱", "deck": "美国三区 1 台 e2-micro、30GB 标准盘，机器和盘免费。", "facts": [["额度", "e2-micro 1GB，美国三区限定"], ["门槛", "绑卡开结算账号，新号 90 天试用时钟"], ["隐藏费", "公网 IPv4 每月约 3.65 美元，免费额度每月只包 1 小时"]], "pit": "建机默认高级网络层和平衡盘都会悄悄扣钱，要手动改标准层和标准盘。试用结束不升级机器会停。单为这台 1GB 机器不值得，规格不如甲骨文免费档。", "pitLabel": "坑", "src": "核验 2026-12-18，官方免费层与网络定价，未实测开通。官方：cloud.google.com/free", "url": "https://cloud.google.com/free", "status": "pitfall", "deadline": "", "deadlineType": "", "verified": "2026-12-18", "types": ["云主机"], "gates": ["需绑卡"], "usage": "需自己部署", "sort": 15}, {"slug": "115-space", "title": "115 周年空间：最高 205TB，新用户领不了", "deck": "注册年限每年 5TB 最高 90TB，付费支持最高 115TB，但新账号两边都要先开 VIP。", "facts": [["额度", "年限空间每年 5TB 最高 90TB，付费支持空间最高 115TB"], ["门槛", "2026 年 2 月 20 日前注册免费领，之后注册领取时须是 VIP"], ["截止", "2027 年 2 月 20 日"]], "pit": "新注册账号活动页直接写升级 VIP 才能领。绑手机号不支持虚拟号段，一个手机号只认首个账号。非 VIP 每月约 50GB 流量，空间再大也搬不动。", "pitLabel": "坑", "src": "核验 2026-12-17，新注册账号实测，活动页显示不满足领取条件。官方：115.com", "url": "https://115.com", "status": "pitfall", "deadline": "2027-02-20", "deadlineType": "", "verified": "2026-12-17", "types": ["存储"], "gates": ["限时", "新账号需VIP"], "usage": "网页直接用", "sort": 16}, {"slug": "marvis", "title": "腾讯 Marvis：每天 1000 万 Token，系统级 AI 管家", "deck": "能管文件、浏览器和已装应用，和 WorkBuddy 同类，实测可用。", "facts": [["额度", "每人每天 1000 万 Token，按账号算、多端共用（媒体与官方新闻口径）"], ["门槛", "官网免费下载，QQ 或微信登录，无邀请码"], ["规格", "Windows 建议 6 核 16GB 起，Mac 需 M1 以上"]], "pit": "额度只能在 Marvis 客户端内消耗，拿不到 API Key，接不了自己的项目。它要系统级权限，文件和浏览器登录态都归它管，日常号和发布号别混。效率模式走云端，文件内容会上传，敏感资料切本地模式。官方文档没写死长期免费，以后可能改基础配额加收费。", "pitLabel": "提醒", "src": "核验 2026-12-20，实测试用；每日额度为媒体与官方新闻口径，官方文档未写死长期政策，以客户端显示为准。官方：marvis.qq.com", "url": "https://marvis.qq.com", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-20", "types": ["AI助手"], "gates": ["免绑卡"], "usage": "仅客户端内", "sort": 17}, {"slug": "wechat-miniprogram", "title": "微信小程序成长计划：10 亿混元 Token 加 10 万张生图", "deck": "数字很大，但只能在小程序里花。没有小程序项目的人，领了也花不出去。", "facts": [["额度", "10 亿 Token + 10 万张生图，申请成功起 6 个月有效"], ["门槛", "要有小程序账号，微信公众平台「行业能力 → 小程序成长计划」报名，一个小程序只能参加一次"], ["截止", "2026 年 12 月 31 日前报名；6 个月时钟从申请算，月底再领更划算"]], "pit": "只能从小程序基础库、云函数/云托管和 CloudBase 控制台调用，拿不到通用 API Key。官方文档写明 12 月 24 日起收紧调用来源治理，非允许来源不再扣免费额度，网上反代外用的路子基本堵死，别按反代预期领。还有账号绑定不可逆：小程序没绑腾讯云账号时报名会默认新建一个，领后不能换，已有腾讯云账号的先绑好再报名。", "pitLabel": "坑", "src": "核验 2026-12-20，官方文档核验，未实测领取。官方：腾讯云开发 CloudBase 文档", "url": "https://docs.cloudbase.net/en/ai/ai-inspire-plan", "status": "open", "deadline": "2026-12-31", "deadlineType": "", "verified": "2026-12-20", "types": ["Token额度"], "gates": ["限时", "需小程序账号"], "usage": "仅小程序内", "sort": 18}, {"slug": "xiaohuanxiong", "title": "商汤小浣熊：新人最高 10000 积分", "deck": "商汤的 AI 办公助手，做文档、PPT、数据分析，新人积分按步骤领。", "facts": [["额度", "不付费最高 10000 积分：注册 3000 + 桌面端首登 3000 + 移动端首登 3000 + 7 日内活跃 3 天 1000，奖励积分 1 年有效"], ["门槛", "必须通过已有用户的邀请链接完成首次注册，先自己注册就绑不上、领不到"], ["免费版", "每日 300 积分，0 点重置不累计，仅标准模型"]], "pit": "顺序不能错，邀请链接要在注册之前用。积分只能在小浣熊产品内消耗，拿不到通用 API。网上说的「2.5 亿 Token」是非官方估算，官方没公布积分换 Token 的换算，别按那个数字预期。和 WorkBuddy、Marvis 功能重叠，已有同类工具的人按需领。", "pitLabel": "坑", "src": "核验 2026-12-21，官方任务页核验，实测确认。官方：xiaohuanxiong.com/events/tasks", "url": "https://xiaohuanxiong.com/events/tasks", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-21", "types": ["AI助手"], "gates": ["需邀请", "新人专属"], "usage": "仅客户端内", "sort": 19}, {"slug": "junie-lite", "title": "JetBrains Junie Lite：免费编码智能体，近乎不限量", "deck": "JetBrains 编码智能体 Junie 的免费档，在 IDE 里或命令行里帮你写代码，免绑卡。", "facts": [["额度", "官方不公布数字，正常使用「近乎不限量」，撞到模型容量上限直接停、不降级"], ["门槛", "任一 JetBrains 账号（含免费账号）登录 Junie，首次请求自动开通，免绑卡、免报名"], ["入口", "JetBrains Air（IDE 内）或 Junie CLI，CLI 里 /model 手选 Junie Lite"]], "pit": "只能在 Junie 里用，拿不到 API Key 带走接自己的项目，AI Assistant 里也没有这档。有效期官方口径有冲突：现行文档写常驻免费、不过期，第三方转述曾写到 2026 年 12 月 31 日，官方站内没核到那句，12 月 31 日后我们复查。底层模型官方可不通知更换，别把工作流绑在具体模型上。和 WorkBuddy、Marvis 有重叠，只缺一个写代码的再装。", "pitLabel": "坑", "src": "核验 2026-12-22，官方文档核验。官方：junie.jetbrains.com/docs/junie-lite", "url": "https://junie.jetbrains.com/docs/junie-lite.html", "status": "open", "deadline": "", "deadlineType": "", "verified": "2026-12-22", "types": ["编程工具"], "gates": ["免绑卡"], "usage": "仅客户端内", "sort": 20}];
const LEGACY_MAP = {};
SEED.forEach((e, i) => { LEGACY_MAP['e' + i] = e.slug; });
if (db.prepare('SELECT COUNT(*) AS n FROM entries').get().n === 0) {
  const ins = db.prepare('INSERT INTO entries(slug,title,deck,facts,pit,pit_label,src,url,status,deadline,deadline_type,verified,types,gates,usage,sort,published,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)');
  const t = Date.now();
  for (const e of SEED) ins.run(e.slug, e.title, e.deck, JSON.stringify(e.facts), e.pit, e.pitLabel, e.src, e.url, e.status, e.deadline, e.deadlineType, e.verified, JSON.stringify(e.types), JSON.stringify(e.gates), e.usage, e.sort, t, t);
  console.log('[seed] imported ' + SEED.length + ' entries');
}
// 老数据迁移：收藏/评论的 e0-e20 位置编号 -> 永久 slug（幂等）
for (const [oldId, slug] of Object.entries(LEGACY_MAP)) {
  db.prepare('UPDATE OR IGNORE favorites SET entry_id=? WHERE entry_id=?').run(slug, oldId);
  db.prepare('DELETE FROM favorites WHERE entry_id=?').run(oldId); // 与已迁移行冲突的残留
  db.prepare('UPDATE comments SET entry_id=? WHERE entry_id=?').run(slug, oldId);
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const now = () => Date.now();
const CODE_TTL = 15 * 6e4, CODE_MAX_ATTEMPTS = 5, RESEND_COOLDOWN = 6e4;

const hits = new Map();
function rateLimit(key, max, windowMs) {
  const t = now(), arr = (hits.get(key) || []).filter(x => t - x < windowMs);
  if (arr.length >= max) return false;
  arr.push(t); hits.set(key, arr); return true;
}
function hashPass(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPass(pw, stored) {
  const [salt, hash] = String(stored).split(':');
  if (!salt || !hash) return false;
  return crypto.timingSafeEqual(crypto.scryptSync(pw, salt, 64), Buffer.from(hash, 'hex'));
}
function makeSession(userId) {
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES(?,?,?)').run(crypto.createHash('sha256').update(token).digest('hex'), userId, now() + 30 * 864e5);
  return token;
}
function sessionUser(req) {
  const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{64})/);
  if (!m) return null;
  const th = crypto.createHash('sha256').update(m[1]).digest('hex');
  return db.prepare('SELECT u.id,u.email,u.verified,u.nickname FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?').get(th, now()) || null;
}
const isAdmin = u => !!u && ADMIN_EMAIL && u.email === ADMIN_EMAIL;
const isVerified = u => !!u && (u.verified === 1 || isAdmin(u));
const canPost = u => isVerified(u) || !VERIFY_ENFORCED;
const displayName = u => (u.nickname && u.nickname.trim()) ? u.nickname.trim() : ('牧羊人' + u.id);

async function sendMail(to, subject, text) {
  if (!MAIL_CONFIGURED) {
    if (IS_PROD) return { sent: false, configured: false };
    console.log('[mail-dev] to=' + to + ' subject=' + subject + '\n' + text);
    return { sent: false, configured: false, dev: true };
  }
  try {
    const r = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: { 'Authorization': 'Bearer ' + RESEND_API_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from: MAIL_FROM, to: [to], subject, text }),
      signal: AbortSignal.timeout(10000),
    });
    if (!r.ok) { console.error('[mail] resend status ' + r.status); return { sent: false, configured: true }; }
    return { sent: true, configured: true };
  } catch (e) { console.error('[mail] send failed: ' + e.message); return { sent: false, configured: true }; }
}
function issueCode(user, purpose) {
  db.prepare('UPDATE email_codes SET used=1 WHERE user_id=? AND purpose=? AND used=0').run(user.id, purpose);
  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  db.prepare('INSERT INTO email_codes(user_id,purpose,code_hash,expires,created) VALUES(?,?,?,?,?)').run(user.id, purpose, hashPass(code), now() + CODE_TTL, now());
  return code;
}
async function mailCode(user, purpose) {
  const code = issueCode(user, purpose);
  const what = purpose === 'verify' ? '验证邮箱' : '找回密码';
  return sendMail(user.email, what + '验证码 ' + code, '你的赛博牧羊人' + what + '验证码是：' + code + '\n15 分钟内有效。不是你本人操作就忽略这封。');
}
function checkCode(userId, purpose, code) {
  const row = db.prepare('SELECT * FROM email_codes WHERE user_id=? AND purpose=? AND used=0 ORDER BY id DESC LIMIT 1').get(userId, purpose);
  if (!row) return { ok: false, error: '没有可用的验证码，先点重发' };
  if (row.expires <= now()) { db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id); return { ok: false, error: '验证码过期了，点重发' }; }
  if (row.attempts >= CODE_MAX_ATTEMPTS) { db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id); return { ok: false, error: '输错太多次，验证码已作废，点重发' }; }
  if (!/^\d{6}$/.test(String(code || '')) || !verifyPass(String(code), row.code_hash)) {
    db.prepare('UPDATE email_codes SET attempts=attempts+1 WHERE id=?').run(row.id);
    return { ok: false, error: '验证码不对' };
  }
  db.prepare('UPDATE email_codes SET used=1 WHERE id=?').run(row.id);
  return { ok: true };
}
function lastCodeAt(userId, purpose) {
  const row = db.prepare('SELECT MAX(created) AS t FROM email_codes WHERE user_id=? AND purpose=?').get(userId, purpose);
  return row && row.t ? row.t : 0;
}
const captchas = new Map();
function newCaptcha() {
  const a = 2 + Math.floor(Math.random() * 8), b = 2 + Math.floor(Math.random() * 8);
  const id = crypto.randomBytes(8).toString('hex');
  captchas.set(id, { ans: a + b, exp: now() + 10 * 6e4 });
  return { id, q: a + ' + ' + b + ' =?' };
}
function checkCaptcha(id, ans) {
  const c = captchas.get(id);
  if (!c) return false;
  captchas.delete(id);
  return c.exp > now() && Number(ans) === c.ans;
}
function send(res, code, obj, headers) {
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers || {}));
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '', size = 0;
    req.on('data', c => { size += c.length; if (size > 65536) { reject(new Error('too large')); req.destroy(); } data += c; });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('bad json')); } });
    req.on('error', reject);
  });
}
const cookieFor = token => `sid=${token}; HttpOnly; Path=/; Max-Age=${30 * 86400}; SameSite=Lax` + (IS_PROD ? '; Secure' : '');
const MAIL_NOT_CONFIGURED_MSG = '邮箱验证还没配置好（站长未配发信），暂时收不到验证码';
const indexHtml = () => fs.readFileSync(path.join(__dirname, 'index.html'));

function entryOut(r) {
  let contributor = null;
  if (r.contributor_id) {
    const cu = db.prepare('SELECT id,nickname FROM users WHERE id=?').get(r.contributor_id);
    if (cu) contributor = displayName(cu);
  }
  return {
    slug: r.slug, title: r.title, deck: r.deck, facts: JSON.parse(r.facts || '[]'),
    pit: r.pit, pitLabel: r.pit_label, src: r.src, url: r.url, status: r.status,
    deadline: r.deadline, deadlineType: r.deadline_type, verified: r.verified,
    types: JSON.parse(r.types || '[]'), gates: JSON.parse(r.gates || '[]'), usage: r.usage,
    sort: r.sort, published: r.published === 1, contributor, created: r.created, updated: r.updated,
  };
}
const getEntry = slug => db.prepare('SELECT * FROM entries WHERE slug=?').get(slug);
function cleanTags(v) {
  if (!Array.isArray(v)) return [];
  return v.map(x => String(x).trim().slice(0, 20)).filter(Boolean).slice(0, 8);
}
function validateEntry(b, partial) {
  const e = {};
  const str = (k, max) => { if (b[k] !== undefined) e[k] = String(b[k]).trim().slice(0, max); };
  str('title', 120); str('deck', 300); str('pit', 1000); str('pitLabel', 10); str('src', 300);
  str('url', 500); str('deadline', 10); str('deadlineType', 10); str('verified', 10); str('usage', 20);
  if (b.status !== undefined) e.status = ['open', 'pitfall', 'expired'].includes(b.status) ? b.status : 'open';
  if (b.types !== undefined) e.types = cleanTags(b.types);
  if (b.gates !== undefined) e.gates = cleanTags(b.gates);
  if (b.facts !== undefined) e.facts = (Array.isArray(b.facts) ? b.facts : []).map(f => [String((f || [])[0] || '').slice(0, 20), String((f || [])[1] || '').slice(0, 300)]).filter(f => f[0] || f[1]).slice(0, 8);
  if (b.sort !== undefined) e.sort = Number(b.sort) || 0;
  if (b.published !== undefined) e.published = b.published ? 1 : 0;
  if (!partial && !e.title) return null;
  if (e.url && !/^https?:\/\/[^\s]+$/.test(e.url)) return null;
  if (e.deadline && !/^\d{4}-\d{2}-\d{2}$/.test(e.deadline)) return null;
  return e;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const ip = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').split(',')[0].trim();
  try {
    if (p === '/' || p === '/index.html' || /^\/deal\/[a-z0-9-]+$/.test(p)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(indexHtml());
    }
    if (p === '/healthz') return send(res, 200, { ok: true, mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED });
    if (!p.startsWith('/api/')) return send(res, 404, { error: 'not found' });

    if (p === '/api/captcha' && req.method === 'GET') return send(res, 200, newCaptcha());

    // ---- 条目公开读 ----
    if (p === '/api/entries' && req.method === 'GET') {
      const rows = db.prepare('SELECT * FROM entries WHERE published=1 ORDER BY sort, created').all();
      return send(res, 200, { entries: rows.map(entryOut) });
    }
    if (p === '/api/leaderboard' && req.method === 'GET') {
      const rows = db.prepare(`SELECT u.id,u.nickname,COUNT(*) AS n FROM submissions s JOIN users u ON u.id=s.user_id
        WHERE s.status='approved' GROUP BY u.id ORDER BY n DESC, MIN(s.created) LIMIT 20`).all();
      return send(res, 200, { leaders: rows.map(r => ({ name: displayName(r), count: r.n })) });
    }
    if (p === '/api/activity' && req.method === 'GET') {
      const today = new Date(); today.setHours(0, 0, 0, 0);
      const all = db.prepare('SELECT * FROM entries WHERE published=1').all().map(entryOut);
      const soon = all.filter(e => {
        if (!e.deadline || e.status === 'expired') return false;
        const d = Math.round((new Date(e.deadline + 'T00:00:00') - today) / 864e5);
        return d >= 0 && d <= 7;
      }).sort((a, b) => a.deadline < b.deadline ? -1 : 1);
      const fresh = all.slice().sort((a, b) => (b.verified || '') < (a.verified || '') ? -1 : 1).slice(0, 5);
      const u = sessionUser(req);
      let favSoon = [];
      if (u) {
        const favs = new Set(db.prepare('SELECT entry_id FROM favorites WHERE user_id=?').all(u.id).map(r => r.entry_id));
        favSoon = soon.filter(e => favs.has(e.slug));
      }
      return send(res, 200, { fresh, soon, favSoon });
    }

    if (p === '/api/register' && req.method === 'POST') {
      if (!rateLimit('reg:' + ip, 5, 36e5)) return send(res, 429, { error: '注册太频繁，稍后再试' });
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const nickname = String(b.nickname || '').trim().slice(0, 20);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return send(res, 400, { error: '邮箱格式不对' });
      if (String(b.password || '').length < 8) return send(res, 400, { error: '密码至少 8 位' });
      if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试' });
      if (db.prepare('SELECT id FROM users WHERE email=?').get(email)) return send(res, 409, { error: '这个邮箱已注册，直接登录' });
      const info = db.prepare('INSERT INTO users(email,pass,created,verified,nickname) VALUES(?,?,?,0,?)').run(email, hashPass(b.password), now(), nickname);
      const user = { id: Number(info.lastInsertRowid), email, verified: 0, nickname };
      const mail = VERIFY_ENFORCED ? await mailCode(user, 'verify') : { sent: false, configured: false };
      return send(res, 201, {
        email, nickname: displayName(user), admin: isAdmin(user), verified: isVerified(user),
        mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED, mailSent: mail.sent,
        warning: !VERIFY_ENFORCED ? '注册成功。邮箱验证暂未开启，评论和投稿照常（先审后显）；密码忘了暂时找不回，记好密码。' : (MAIL_CONFIGURED ? (mail.sent ? null : '验证邮件没发出去，稍后点重发') : '测试模式：验证码打在服务端日志里'),
      }, { 'Set-Cookie': cookieFor(makeSession(user.id)) });
    }
    if (p === '/api/login' && req.method === 'POST') {
      if (!rateLimit('login:' + ip, 20, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试' });
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if (!u || !verifyPass(String(b.password || ''), u.pass)) return send(res, 401, { error: '邮箱或密码不对' });
      return send(res, 200, { email, nickname: displayName(u), admin: isAdmin(u), verified: isVerified(u), mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED }, { 'Set-Cookie': cookieFor(makeSession(u.id)) });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const m = (req.headers.cookie || '').match(/(?:^|;\s*)sid=([a-f0-9]{64})/);
      if (m) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(crypto.createHash('sha256').update(m[1]).digest('hex'));
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax' });
    }
    if (p === '/api/password/forgot' && req.method === 'POST') {
      if (!rateLimit('forgot:' + ip, 5, 36e5)) return send(res, 429, { error: '太频繁，稍后再试' });
      const b = await readBody(req);
      if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试' });
      if (IS_PROD && !MAIL_CONFIGURED) return send(res, 503, { error: MAIL_NOT_CONFIGURED_MSG + '，密码暂时找不回' });
      const email = String(b.email || '').trim().toLowerCase();
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if (u && now() - lastCodeAt(u.id, 'reset') >= RESEND_COOLDOWN && rateLimit('reset:' + u.id, 5, 36e5)) await mailCode(u, 'reset');
      return send(res, 200, { ok: true, message: '如果这个邮箱注册过，重置验证码已发到邮箱，15 分钟内有效' });
    }
    if (p === '/api/password/reset' && req.method === 'POST') {
      if (!rateLimit('resettry:' + ip, 10, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试' });
      const b = await readBody(req);
      const email = String(b.email || '').trim().toLowerCase();
      if (String(b.newPassword || '').length < 8) return send(res, 400, { error: '新密码至少 8 位' });
      const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
      if (!u) return send(res, 400, { error: '验证码不对或已过期' });
      const chk = checkCode(u.id, 'reset', b.code);
      if (!chk.ok) return send(res, 400, { error: chk.error });
      db.prepare('UPDATE users SET pass=?, verified=1 WHERE id=?').run(hashPass(b.newPassword), u.id);
      db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
      return send(res, 200, { email, admin: isAdmin(u), verified: true }, { 'Set-Cookie': cookieFor(makeSession(u.id)) });
    }
    if (p === '/api/me' && req.method === 'GET') {
      const u = sessionUser(req);
      if (!u) return send(res, 200, { user: null, mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED });
      const favs = db.prepare('SELECT entry_id FROM favorites WHERE user_id=?').all(u.id).map(r => r.entry_id);
      return send(res, 200, { user: { email: u.email, nickname: displayName(u), rawNickname: u.nickname || '', admin: isAdmin(u), verified: isVerified(u) }, favorites: favs, mailConfigured: MAIL_CONFIGURED, verifyEnforced: VERIFY_ENFORCED });
    }
    // 评论公开读（只显示已审核），含点赞数与本人是否点过
    if (p === '/api/comments' && req.method === 'GET') {
      const entry = url.searchParams.get('entry') || '';
      if (!SLUG_RE.test(entry)) return send(res, 400, { error: '条目不对' });
      const me = sessionUser(req);
      const rows = db.prepare(`SELECT c.id,c.body,c.created,c.parent_id,c.user_id,u.nickname,
        (SELECT COUNT(*) FROM comment_likes l WHERE l.comment_id=c.id) AS likes
        FROM comments c JOIN users u ON u.id=c.user_id WHERE c.entry_id=? AND c.status='approved' ORDER BY c.created`).all(entry);
      const liked = me ? new Set(db.prepare('SELECT comment_id FROM comment_likes WHERE user_id=?').all(me.id).map(r => r.comment_id)) : new Set();
      return send(res, 200, {
        comments: rows.map(c => ({
          id: c.id, body: c.body, created: c.created, parentId: c.parent_id,
          name: displayName({ id: c.user_id, nickname: c.nickname }), likes: c.likes,
          liked: liked.has(c.id), mine: !!me && me.id === c.user_id,
        })),
      });
    }

    const u = sessionUser(req);
    if (!u) return send(res, 401, { error: '先登录' });

    if (p === '/api/me' && req.method === 'PATCH') {
      const b = await readBody(req);
      const nickname = String(b.nickname || '').trim().slice(0, 20);
      db.prepare('UPDATE users SET nickname=? WHERE id=?').run(nickname, u.id);
      return send(res, 200, { nickname: displayName({ id: u.id, nickname }) });
    }
    if (p === '/api/verify' && req.method === 'POST') {
      if (isVerified(u)) return send(res, 200, { verified: true });
      if (!rateLimit('verifytry:' + u.id, 10, 36e5)) return send(res, 429, { error: '尝试太多次，稍后再试' });
      const b = await readBody(req);
      const chk = checkCode(u.id, 'verify', b.code);
      if (!chk.ok) return send(res, 400, { error: chk.error });
      db.prepare('UPDATE users SET verified=1 WHERE id=?').run(u.id);
      return send(res, 200, { verified: true });
    }
    if (p === '/api/verify/resend' && req.method === 'POST') {
      if (isVerified(u)) return send(res, 200, { verified: true });
      if (IS_PROD && !MAIL_CONFIGURED) return send(res, 503, { error: MAIL_NOT_CONFIGURED_MSG });
      const wait = RESEND_COOLDOWN - (now() - lastCodeAt(u.id, 'verify'));
      if (wait > 0) return send(res, 429, { error: '发得太勤，' + Math.ceil(wait / 1000) + ' 秒后再点重发' });
      if (!rateLimit('resend:' + u.id, 5, 36e5)) return send(res, 429, { error: '重发太多次，一小时后再试' });
      const mail = await mailCode(u, 'verify');
      if (MAIL_CONFIGURED && !mail.sent) return send(res, 502, { error: '验证邮件没发出去，稍后再试' });
      return send(res, 200, { ok: true, mailSent: mail.sent });
    }
    if (p === '/api/favorites' && req.method === 'POST') {
      const b = await readBody(req);
      if (!SLUG_RE.test(String(b.entry || '')) || !getEntry(b.entry)) return send(res, 400, { error: '条目不对' });
      const exists = db.prepare('SELECT 1 FROM favorites WHERE user_id=? AND entry_id=?').get(u.id, b.entry);
      if (exists) { db.prepare('DELETE FROM favorites WHERE user_id=? AND entry_id=?').run(u.id, b.entry); return send(res, 200, { favorited: false }); }
      db.prepare('INSERT INTO favorites VALUES(?,?,?)').run(u.id, b.entry, now());
      return send(res, 200, { favorited: true });
    }
    const unverifiedBlock = () => send(res, 403, { error: '先验证邮箱才能评论和投稿，验证码在注册邮箱里，页面上方可以填', code: 'unverified' });

    if (p === '/api/comments' && req.method === 'POST') {
      if (!canPost(u)) return unverifiedBlock();
      if (!rateLimit('comment:' + u.id, 20, 36e5)) return send(res, 429, { error: '评论太频繁，稍后再试' });
      const b = await readBody(req);
      const body = String(b.body || '').trim();
      if (!SLUG_RE.test(String(b.entry || '')) || !getEntry(b.entry)) return send(res, 400, { error: '条目不对' });
      if (!body || body.length > 500) return send(res, 400, { error: '评论 1-500 字' });
      let parentId = null;
      if (b.parentId) {
        const parent = db.prepare("SELECT id FROM comments WHERE id=? AND entry_id=? AND status='approved'").get(Number(b.parentId), b.entry);
        if (!parent) return send(res, 400, { error: '回复的评论不存在' });
        parentId = parent.id;
      }
      const status = isAdmin(u) ? 'approved' : 'pending';
      const info = db.prepare('INSERT INTO comments(user_id,entry_id,body,status,created,parent_id) VALUES(?,?,?,?,?,?)').run(u.id, b.entry, body, status, now(), parentId);
      return send(res, 201, { status, id: Number(info.lastInsertRowid) });
    }
    if (p === '/api/comments/like' && req.method === 'POST') {
      const b = await readBody(req);
      const c = db.prepare("SELECT id FROM comments WHERE id=? AND status='approved'").get(Number(b.id));
      if (!c) return send(res, 404, { error: '评论不存在' });
      const exists = db.prepare('SELECT 1 FROM comment_likes WHERE comment_id=? AND user_id=?').get(c.id, u.id);
      if (exists) db.prepare('DELETE FROM comment_likes WHERE comment_id=? AND user_id=?').run(c.id, u.id);
      else db.prepare('INSERT INTO comment_likes VALUES(?,?,?)').run(c.id, u.id, now());
      const likes = db.prepare('SELECT COUNT(*) AS n FROM comment_likes WHERE comment_id=?').get(c.id).n;
      return send(res, 200, { liked: !exists, likes });
    }
    if (p === '/api/comments' && req.method === 'DELETE') {
      const b = await readBody(req);
      const c = db.prepare('SELECT * FROM comments WHERE id=?').get(Number(b.id));
      if (!c || (c.user_id !== u.id && !isAdmin(u))) return send(res, 404, { error: '评论不存在' });
      db.prepare('DELETE FROM comment_likes WHERE comment_id=?').run(c.id);
      db.prepare('DELETE FROM comments WHERE id=?').run(c.id);
      return send(res, 200, { ok: true });
    }
    if (p === '/api/submissions' && req.method === 'POST') {
      if (!canPost(u)) return unverifiedBlock();
      if (!rateLimit('submit:' + u.id, 5, 864e5)) return send(res, 429, { error: '今天投稿够多了，明天再来' });
      const b = await readBody(req);
      const title = String(b.title || '').trim(), link = String(b.url || '').trim(), note = String(b.note || '').trim();
      if (!title || title.length > 100) return send(res, 400, { error: '标题 1-100 字' });
      if (!/^https?:\/\/[^\s]+$/.test(link) || link.length > 500) return send(res, 400, { error: '链接要以 http 开头' });
      if (note.length > 500) return send(res, 400, { error: '说明最多 500 字' });
      if (!checkCaptcha(b.captchaId, b.captchaAns)) return send(res, 400, { error: '验证码不对，换一题再试' });
      db.prepare('INSERT INTO submissions(user_id,title,url,note,created) VALUES(?,?,?,?,?)').run(u.id, title, link, note, now());
      return send(res, 201, { status: 'pending' });
    }
    if (p === '/api/my' && req.method === 'GET') {
      const comments = db.prepare('SELECT id,entry_id,body,status,created FROM comments WHERE user_id=? ORDER BY created DESC LIMIT 50').all(u.id);
      const submissions = db.prepare('SELECT id,title,url,note,status,created FROM submissions WHERE user_id=? ORDER BY created DESC LIMIT 50').all(u.id);
      const favRows = db.prepare('SELECT e.* FROM favorites f JOIN entries e ON e.slug=f.entry_id WHERE f.user_id=? ORDER BY f.created DESC').all(u.id);
      const approved = db.prepare("SELECT COUNT(*) AS n FROM submissions WHERE user_id=? AND status='approved'").get(u.id).n;
      return send(res, 200, { comments, submissions, favorites: favRows.map(entryOut), approvedSubmissions: approved });
    }

    // ---- 管理员 ----
    if (p.startsWith('/api/admin/')) {
      if (!isAdmin(u)) return send(res, 403, { error: '不是管理员' });
      if (p === '/api/admin/pending' && req.method === 'GET') {
        const comments = db.prepare(`SELECT c.id,c.entry_id,c.body,c.created,u.email,u.nickname,c.user_id FROM comments c JOIN users u ON u.id=c.user_id WHERE c.status='pending' ORDER BY c.created`).all();
        const submissions = db.prepare(`SELECT s.id,s.title,s.url,s.note,s.created,u.email,u.nickname,s.user_id FROM submissions s JOIN users u ON u.id=s.user_id WHERE s.status='pending' ORDER BY s.created`).all();
        return send(res, 200, { comments, submissions });
      }
      if (p === '/api/admin/review' && req.method === 'POST') {
        const b = await readBody(req);
        const table = b.kind === 'comment' ? 'comments' : b.kind === 'submission' ? 'submissions' : null;
        if (!table || !['approved', 'rejected'].includes(b.decision)) return send(res, 400, { error: '参数不对' });
        db.prepare(`UPDATE ${table} SET status=? WHERE id=?`).run(b.decision, Number(b.id));
        return send(res, 200, { ok: true });
      }
      if (p === '/api/admin/review-batch' && req.method === 'POST') {
        const b = await readBody(req);
        const table = b.kind === 'comment' ? 'comments' : b.kind === 'submission' ? 'submissions' : null;
        const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean).slice(0, 100);
        if (!table || !['approved', 'rejected'].includes(b.decision) || !ids.length) return send(res, 400, { error: '参数不对' });
        const stmt = db.prepare(`UPDATE ${table} SET status=? WHERE id=? AND status='pending'`);
        let n = 0;
        for (const id of ids) n += Number(stmt.run(b.decision, id).changes);
        return send(res, 200, { ok: true, changed: n });
      }
      if (p === '/api/admin/entries' && req.method === 'GET') {
        return send(res, 200, { entries: db.prepare('SELECT * FROM entries ORDER BY sort, created').all().map(entryOut) });
      }
      if (p === '/api/admin/entries' && req.method === 'POST') {
        const b = await readBody(req);
        const slug = String(b.slug || '').trim().toLowerCase();
        if (!SLUG_RE.test(slug)) return send(res, 400, { error: 'slug 只能小写字母数字连字符' });
        if (getEntry(slug)) return send(res, 409, { error: '这个 slug 已存在' });
        const e = validateEntry(b, false);
        if (!e) return send(res, 400, { error: '条目参数不对（标题必填、链接要 http 开头、截止格式 YYYY-MM-DD）' });
        db.prepare('INSERT INTO entries(slug,title,deck,facts,pit,pit_label,src,url,status,deadline,deadline_type,verified,types,gates,usage,sort,published,contributor_id,created,updated) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
          .run(slug, e.title, e.deck || '', JSON.stringify(e.facts || []), e.pit || '', e.pitLabel || '坑', e.src || '', e.url || '', e.status || 'open', e.deadline || '', e.deadlineType || '', e.verified || '', JSON.stringify(e.types || []), JSON.stringify(e.gates || []), e.usage || '', e.sort || 0, e.published === undefined ? 1 : e.published, b.contributorId ? Number(b.contributorId) : null, now(), now());
        return send(res, 201, { entry: entryOut(getEntry(slug)) });
      }
      const entryMatch = p.match(/^\/api\/admin\/entries\/([a-z0-9-]+)$/);
      if (entryMatch && req.method === 'PUT') {
        const slug = entryMatch[1];
        if (!getEntry(slug)) return send(res, 404, { error: '条目不存在' });
        const b = await readBody(req);
        const e = validateEntry(b, true);
        if (!e) return send(res, 400, { error: '条目参数不对' });
        const colMap = { title: 'title', deck: 'deck', pit: 'pit', pitLabel: 'pit_label', src: 'src', url: 'url', status: 'status', deadline: 'deadline', deadlineType: 'deadline_type', verified: 'verified', usage: 'usage', sort: 'sort', published: 'published' };
        const sets = [], vals = [];
        for (const [k, col] of Object.entries(colMap)) if (e[k] !== undefined) { sets.push(col + '=?'); vals.push(e[k]); }
        if (e.facts !== undefined) { sets.push('facts=?'); vals.push(JSON.stringify(e.facts)); }
        if (e.types !== undefined) { sets.push('types=?'); vals.push(JSON.stringify(e.types)); }
        if (e.gates !== undefined) { sets.push('gates=?'); vals.push(JSON.stringify(e.gates)); }
        if (!sets.length) return send(res, 400, { error: '没什么可改的' });
        sets.push('updated=?'); vals.push(now(), slug);
        db.prepare(`UPDATE entries SET ${sets.join(',')} WHERE slug=?`).run(...vals);
        return send(res, 200, { entry: entryOut(getEntry(slug)) });
      }
      if (entryMatch && req.method === 'DELETE') {
        const slug = entryMatch[1];
        const b = await readBody(req);
        if (b.confirm !== true) return send(res, 400, { error: '删除需要二次确认' });
        if (!getEntry(slug)) return send(res, 404, { error: '条目不存在' });
        db.prepare('DELETE FROM entries WHERE slug=?').run(slug);
        return send(res, 200, { ok: true });
      }
      const toEntry = p.match(/^\/api\/admin\/submissions\/(\d+)\/to-entry$/);
      if (toEntry && req.method === 'POST') {
        const sub = db.prepare('SELECT * FROM submissions WHERE id=?').get(Number(toEntry[1]));
        if (!sub) return send(res, 404, { error: '投稿不存在' });
        const b = await readBody(req);
        let slug = String(b.slug || '').trim().toLowerCase();
        if (!slug) slug = 'deal-' + sub.id;
        if (!SLUG_RE.test(slug)) return send(res, 400, { error: 'slug 只能小写字母数字连字符' });
        if (getEntry(slug)) return send(res, 409, { error: '这个 slug 已存在' });
        const maxSort = db.prepare('SELECT COALESCE(MAX(sort),0) AS m FROM entries').get().m;
        db.prepare('INSERT INTO entries(slug,title,deck,facts,pit,src,url,status,types,gates,usage,sort,published,contributor_id,created,updated) VALUES(?,?,?,\'[]\',?,?,?,?, \'[]\',\'[]\',\'\',?,0,?,?,?)')
          .run(slug, sub.title, sub.note || '', '', '投稿线索，待核验官方条款', sub.url, 'open', maxSort + 1, sub.user_id, now(), now());
        db.prepare("UPDATE submissions SET status='approved' WHERE id=?").run(sub.id);
        return send(res, 201, { entry: entryOut(getEntry(slug)) });
      }
      if (p === '/api/admin/export' && req.method === 'GET') {
        const dump = {
          exportedAt: new Date().toISOString(),
          entries: db.prepare('SELECT * FROM entries').all(),
          users: db.prepare('SELECT id,email,nickname,verified,created FROM users').all(),
          comments: db.prepare('SELECT * FROM comments').all(),
          submissions: db.prepare('SELECT * FROM submissions').all(),
          favorites: db.prepare('SELECT * FROM favorites').all(),
        };
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': 'attachment; filename="cyber-shepherd-backup.json"' });
        return res.end(JSON.stringify(dump));
      }
    }
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    console.error(e);
    return send(res, 400, { error: '请求有问题' });
  }
});
server.listen(PORT, () => console.log('listening on ' + PORT + ', db ' + DB_PATH + ', mail ' + (MAIL_CONFIGURED ? 'resend' : (IS_PROD ? 'NOT CONFIGURED' : 'dev-log'))));

# 赛博牧羊人羊毛汇总站

单 Node 服务（零依赖）：静态页 + API，SQLite 存数据。线上 https://cyber-shepherd.com

- `index.html` 前端（条目列表/四层标签筛选/详情页/我的主页/后台管理，全部内联）
- `server.js` 后端：条目数据库（永久 slug，详情页 `/deal/<slug>`）、注册/登录（昵称+邮箱+密码，scrypt 哈希）、邮箱验证、找回密码、收藏、评论（先审后显，可点赞/回复/删自己的）、投稿（待审核，通过计贡献榜，可转条目草稿署名）、站内动态（最新核验/即将截止/收藏提醒）、管理员后台（批量审核、条目新增/编辑/下线/删除二次确认、导出备份 JSON）
- 条目种子：原 21 条写死在 server.js 的 SEED 里，首次启动导入数据库，之后以后台编辑为准，改 SEED 不影响已上线库。老收藏/评论的 e0-e20 编号启动时自动迁移到 slug。
- 标签四层词表锁死（server.js `TAG_VOCAB` 与 index.html 同步），层内多选为或、层间为且，筛选栏只显示词表内且有条目的标签；导入接口与后台编辑只能选词表内，词表外返回 400 并提示可选词表：
  - 状态：可领 / 即将截止（按截止日期自动算 7 天内，不落库）/ 避坑 / 已失效
  - 类型（8）：Token额度、GPU算力、云主机、存储、编程工具、AI助手、模型训练、部署
  - 门槛（6）：免绑卡、需绑卡、需实名、需邀请、新人专属、限时
  - 用法（4）：有API Key、仅客户端内、网页直接用、需自己部署
  - 特殊门槛（需手机号、需绑 Discord、新账号需 VIP、需小程序账号等）不做标签，写进条目事实行/坑里；旧标签启动时自动迁移（需余额冻结→需绑卡，其余词表外去掉并核对正文、没写补进坑）。
- 未验证账号（发信配好、验证强制时）：可收藏，不能评论/投稿。
- 环境变量：`PORT`、`DB_PATH`（线上 `/data/app.db`）、`ADMIN_EMAIL`、`NODE_ENV=production`、`RESEND_API_KEY` + `MAIL_FROM`（如 `赛博牧羊人 <noreply@cyber-shepherd.com>`）
- 没配发信密钥时：非 production 验证码打服务端日志并强制验证；production 验证暂缓，注册/收藏/评论/投稿照常，密码忘了找不回。配好 `RESEND_API_KEY` + `MAIL_FROM` 后验证自动恢复强制。
- 本地跑：`node server.js`，打开 http://localhost:3000
- Railway：启动命令 `node server.js`，Volume 挂 `/data`，`DB_PATH=/data/app.db`

## 第二批（2026-12-22）
- RSS `/feed.xml`（最新核验 + 7 天内即将截止提醒）、`/sitemap.xml`、`/robots.txt`；首页与 `/deal/<slug>` 服务端注入 OG/Twitter/canonical 分享卡片（域名 `SITE_ORIGIN` 环境变量可改，默认 https://cyber-shepherd.com）。
- 领取打卡：登录用户点「我领了」可取消，一人一条一次（主键防刷），条目显示领取人数，可按人数排序，主页有我的打卡。
- 失效举报：登录用户一键举报（可选填原因，每人每天 10 次，同条目待处理举报不重复计数）；条目显示「X 人举报失效，核实中」；后台按条目合并计数，管理员确认后条目自动标已失效，驳回清除。
- PWA：`/manifest.webmanifest` + 牧羊人头像图标（192/512/maskable，base64 内嵌 server.js，因推送走 UTF-8 快照不能放二进制）+ `/sw.js`（只缓存静态壳，API 不缓存，导航网络优先）。

## 第三批（2026-12-22）：每日扫描自动进站
- 导入接口 `POST /api/admin/import-entry`：请求头 `Authorization: Bearer <IMPORT_TOKEN>`，环境变量 `IMPORT_TOKEN` 未配置时接口禁用返回 503。导入条目进后台「扫描进站待审」队列（`review_state='pending'`，不直接上线），管理员预览/编辑后通过上线或驳回（驳回保留记录标已驳回、不上线）。
- 防重复：同 slug 或同官方链接（忽略末尾斜杠/大小写）已存在返回 409 并带已有条目信息。slug 可选，缺省由厂商+标题生成，纯中文标题生成 `deal-日期-哈希`。
- 字段：title、url（必填），vendor、description/deck、deadline、status（open/pitfall/expired 或 可领/避坑/已失效）、types、gates、usage、facts、pit、src、verified、source。调用细节见 workspace 里的《扫描进站说明》。
- `healthz` 新增 `importConfigured` 表示导入接口是否已启用。

## 深色视觉（2026-12-22，用户选定 B 版）
- 全站深墨蓝底（#070b12）+ 霓虹青 #35e0d4 + 金 #c9a86a，衬线大标题，牧羊人头像圆形 logo + 主视觉大图（复用 `/icon-192.png`、`/icon-512.png`，不重复内嵌）。
- 首页两列玻璃感卡片（移动端单列），状态徽章：可领绿/即将截止琥珀/避坑橙红/已失效灰；标签：类型青、门槛金（免绑卡绿）、用法灰；「坑」橙红竖线块。
- 详情页、登录弹窗、投稿、后台、用户主页同风格。PWA manifest/theme-color 改深色，SW 缓存升 v3。只换视觉，功能与数据未动。

# 赛博牧羊人羊毛汇总站

单 Node 服务（零依赖）：静态页 + 用户 API，SQLite 存数据。

- `index.html` 条目页（收藏/评论/投稿/邮箱验证前端内联）
- `server.js` 后端：注册/登录（邮箱+密码，scrypt 哈希，会话 cookie）、邮箱验证（6 位验证码，哈希存储，15 分钟过期）、找回密码、收藏、评论（先审后显）、投稿（待审核）、管理员审核
- 未验证账号（发信配好、验证强制时）：可收藏，不能评论/投稿（私人行为放行，公开/待审内容拦截防垃圾）
- 环境变量：`PORT`（平台注入）、`DB_PATH`（数据库文件路径，线上指到卷，如 `/data/app.db`）、`ADMIN_EMAIL`（管理员邮箱，该账号登录后可见待审核区）、`NODE_ENV=production`（cookie 加 Secure）、`RESEND_API_KEY` + `MAIL_FROM`（发信，如 `赛博牧羊人 <noreply@你的域名>`）
- 没配发信密钥时：非 production 验证码打服务端日志并强制验证（测试模式）；production 验证暂缓（2026-12-21 站长决定先不买域名、无验证上线）：注册/收藏/评论/投稿照常，评论投稿仍先审，密码忘了找不回。以后配好 `RESEND_API_KEY` + `MAIL_FROM` 验证自动恢复强制，此前未验证账号届时需补验证才能评论/投稿。
- 发信走 Resend：需自有域名在 Resend 做 SPF/DKIM 验证（测试域名 onboarding@resend.dev 只能发给账号本人，不能给用户发验证信）
- 本地跑：`node server.js`，打开 http://localhost:3000
- Railway：服务启动命令 `node server.js`，挂 Volume 到 `/data`，设 `DB_PATH=/data/app.db`

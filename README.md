# 赛博牧羊人羊毛汇总站

单 Node 服务（零依赖）：静态页 + 用户 API，SQLite 存数据。

- `index.html` 条目页（收藏/评论/投稿前端内联）
- `server.js` 后端：注册/登录（邮箱+密码，scrypt 哈希，会话 cookie）、收藏、评论（先审后显）、投稿（待审核）、管理员审核
- 环境变量：`PORT`（平台注入）、`DB_PATH`（数据库文件路径，线上指到卷，如 `/data/app.db`）、`ADMIN_EMAIL`（管理员邮箱，该账号登录后可见待审核区）、`NODE_ENV=production`（cookie 加 Secure）
- 本地跑：`node server.js`，打开 http://localhost:3000
- Railway：服务启动命令 `node server.js`，挂 Volume 到 `/data`，设 `DB_PATH=/data/app.db`

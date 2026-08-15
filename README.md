# Gmail 实时收件箱

通过 Gmail IMAP IDLE 接收邮件，并使用 WebSocket 实时展示在浏览器中。

## 启动

```bash
npm install
npm start
```

服务监听 `0.0.0.0:10009`。本机访问 <http://localhost:10009>；外网访问 `http://服务器公网IP:10009`。

账号信息保存在 `.env` 中。该文件已被 Git 忽略，且应保持 `600` 权限。页面使用纯文本渲染邮件正文，不会执行邮件中的 HTML 或脚本。

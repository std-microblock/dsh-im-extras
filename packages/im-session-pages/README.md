# dsh-im-session-pages

为 `dsh-im` 提供**结构性只读单会话详情页**（`/sessions/<sessionId>`）以及面向不自绘消息的输出会话的「⌨️ 正在工作中」临时链接回复。`output: none` 的会话（如调度路由）和流式渲染器会话不会生成临时链接。

## 原理

同一进程启动第二个监听器（默认 `127.0.0.1:3242`）：
- `/sessions/<id>`：直接向同进程 Web Host 读一份前端 index，注入只读标记后返回，浏览器半自动隐藏侧边栏与输入框，保留父/子代理面包屑与返回导航；
- `/api/*`：在只读监听器内部拦截，仅放行 `READ_ONLY_CALLS` 白名单与本地视图偏好写入，拒绝任何写会话调用以及 `/api/im-panel*` 运维面板接口；
- 其余静态资源与 `/api/remote.mux` WebSocket 升级转发给同进程的完整 GUI（默认 `127.0.0.1:3241`），配合 [`dsh-auth-open`](../auth-open/README.md) 使用时无需向读者暴露浏览器凭据。

## 服务扩展（`ctx.imPages`）

- `pageUrl(sessionId)` / `subagentPageUrl(childId, parentId)`：供 `dsh-im-status-panel`、`dsh-im-whitelist` 等兄弟插件生成可点击链接；
- `registerRoute(prefix, handler)`：供 `dsh-im-artifacts` 等兄弟插件在同一只读端口上挂载额外路由（如 `/agent-artifacts`），无需额外开端口或改反代。

## 配置

```yaml
- id: im-session-pages
  name: dsh-im-session-pages
  config:
    host: 127.0.0.1
    pagePort: 3242
    guiPort: 3241
    baseUrl: https://bot.example.com
    linkReplies: true
```

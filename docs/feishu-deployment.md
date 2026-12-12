# 飞书机器人推荐组装指南

本指南整理了用 `deepseek-harness`（`dsh-im`）+ `dsh-im-extras` 在飞书上搭出一套完整体验（群路由、后台任务、流式进度卡、工作过程折叠控制面板、只读详情页、产物预览、白名单审批、脚本回调）的推荐配置与实战避坑点。

## 架构总览

单进程同时暴露两个本地端口：

1. **Web GUI / 运维面板端口（默认 `127.0.0.1:3241`）**：完整权限的 DSH Web GUI + `im-panel` 运维面板 + `/self-notify/*` 本机回调接口。通过反向代理（如 Caddy）挂 Basic Auth / SSO 仅供运维访问，不对外裸露。
2. **只读会话详情页与产物端口（默认 `127.0.0.1:3242`）**：由 `dsh-im-session-pages` + `dsh-im-artifacts` 提供。强制限流与白名单只读代理 `/api`，只能查看单个会话的实时过程与 `public-root/` 下发布的产物，无法发消息、建会话或改配置，可放心把链接贴在飞书群里。

## `cordis.patch.yml` 参考模板

```yaml
# 1. 基础运行与持久化：将高频写入的 IM 域路由到 SQLite，减少 JSON 整文件写盘
- id: storage-sqlite
  name: "@deepseek-ai/dsh-storage-sqlite"
- id: storage-domain
  config:
    routes:
      im_tasks: sqlite
      im_dispatch: sqlite
      im_card: sqlite
      im_session_auth: sqlite
      im_whitelist: sqlite

# 2. 飞书接入（长连接 WebSocket，无需公网回调域名即可收发消息）
- id: im-feishu
  name: "@deepseek-ai/cordis-plugin-im-adapter-lark"
  config:
    appId: !!js process.env.DSH_FEISHU_APP_ID
    appSecret: !!js process.env.DSH_FEISHU_APP_SECRET
    callbacks: true
    cardStreaming: true

# 3. 调度与流式卡片核心
- id: im-session-tasks
  name: dsh-im-session-tasks
- id: im-output-summary
  name: dsh-im-output-summary
  config:
    firstOutput: first-tool          # 首次工具调用后再出进度卡，简单回复直接一条消息
    progressReasoningEffort: "off"   # 进度摘要关闭思考以降低延迟
- id: im-card
  name: dsh-im-card
- id: im-dispatch
  name: dsh-im-dispatch
  config:
    workerOutput: summary
    # 按需配置 router / worker 的 provider、model、cwd 与默认规则
- id: im-auto-resume
  name: dsh-im-auto-resume
- id: im-user-names
  name: dsh-im-user-names
- id: im-session-auth
  name: dsh-im-session-auth

# 4. 飞书体验增强插件（均可独立开关）
- id: im-reaction
  name: dsh-im-reaction
  config:
    enabled: true
    emoji: Typing                    # 收到消息后挂「工作中」表情，结束后自动撤回

- id: im-session-pages
  name: dsh-im-session-pages
  config:
    host: 127.0.0.1
    pagePort: 3242
    guiPort: 3241
    baseUrl: https://pages.example.com
    linkReplies: true

- id: im-artifacts
  name: dsh-im-artifacts
  config:
    publicRoot: /path/to/public-root
    baseUrl: https://pages.example.com

- id: im-status-panel
  name: dsh-im-status-panel
  config:
    enabled: true
    linkPages: true                  # 配合 im-session-pages 自动变成可点击链接；不装详情页也能独立工作

- id: im-file-refs
  name: dsh-im-file-refs
  config:
    workspaceRoot: /path/to/workspace

- id: im-self-notify
  name: dsh-im-self-notify
  config:
    enabled: true
    baseUrl: http://127.0.0.1:3241

# 5. 运维面板 & 按需可选的权限插件
- id: im-panel
  name: dsh-im-panel

# 若希望机器人只在审批通过的群/私聊里响应，启用白名单插件：
- id: im-whitelist
  name: dsh-im-whitelist
  config:
    enabled: true
    approvalChat: oc_xxxxxxxxxxxxxxxx
    approvalChatName: 审批群
    agentName: My IM Bot
    defaultAllowedChats:
      - oc_xxxxxxxxxxxxxxxx

# 若内部使用飞书项目 (Meegle)，挂载 OAuth Device Code 能力提供方：
- id: feishu-project-auth
  name: dsh-im-feishu-project-auth
  config:
    host: project.feishu.cn

# 若 Web GUI 仅监听 127.0.0.1 且由 Caddy/Nginx 做外层鉴权，可免除 DSH 内置登录页：
- id: auth-open
  name: dsh-auth-open
```

## Caddy 双端口反代示例

```caddyfile
# 1. 只读会话详情页 + 产物预览（面向群成员，无需登录）
pages.example.com {
    reverse_proxy 127.0.0.1:3242
}

# 2. 完整 Web GUI + 运维面板（仅限管理员，务必加外层鉴权）
panel.example.com {
    basic_auth {
        admin $2a$14$REPLACE_WITH_CADDY_HASH_PASSWORD
    }
    reverse_proxy 127.0.0.1:3241
}
```

## 实战调优建议

1. **`im-output-summary` 与 `im-status-panel` 搭配**：当有插件向 `im/streaming-message` 的 `process` 部分贡献内容时（`im-status-panel` 默认提供），流式卡片会在任务结束后把过程卡收起、单独推送一条干净的最终结果卡；不装 `im-session-pages` 时也能享受同样的折叠过程与停止按钮体验。
2. **飞书 Card JSON 2.0 细节**：`im-feishu` 开启 `callbacks: true` 与 `cardStreaming: true` 才能使用流式卡片与交互按钮回调；卡片 Markdown 中尽量避免复杂 HTML 或嵌套表格，长内容优先发布到 `public-root/` 通过 `im-artifacts` 附链接查看。
3. **Web GUI 仅环回监听**：使用 `dsh-auth-open` 时，**务必**保持 `webServer` 仅监听 `127.0.0.1`，绝对不要直接暴露到 `0.0.0.0`。
4. **宿主机文件回传**：如果 Worker 运行在远程容器或受限环境，但需要把宿主机指定目录（如表情包、生成的图表）发到飞书，可以额外挂载 `dsh-im-file-via-fs` 并通过 `allowHostDirs` 严格限定白名单目录。

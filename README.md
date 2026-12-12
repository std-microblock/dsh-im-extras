# dsh-im-extras

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh-im`）的模块化 IM 插件集，独立解耦、按需挂载。

## 界面预览

| 运行概览 | 会话与任务 |
| --- | --- |
| ![运行概览](docs/screenshots/panel-overview.png) | ![会话与任务](docs/screenshots/panel-sessions.jpg) |

| 说话润色 | 表情库 |
| --- | --- |
| ![说话润色](docs/screenshots/panel-polish.jpg) | ![表情库](docs/screenshots/panel-stickers.jpg) |

## 插件列表

- **调度与回调**：[dispatch](packages/im-dispatch/README.md) 群路由 · [tasks](packages/im-session-tasks/README.md) 后台任务 · [auto-resume](packages/im-auto-resume/README.md) 续跑 · [self-notify](packages/im-self-notify/README.md) 脚本回调 / 会话 upsert / 建话题发卡
- **交互与状态**：[summary](packages/im-output-summary/README.md) 进度卡 · [status-panel](packages/im-status-panel/README.md) 折叠工作过程与控制面板 · [card](packages/im-card/README.md) TSX 卡片（飞书/QQ） · [reaction](packages/im-reaction/README.md) 工作中表情回执
- **详情页与产物**：[session-pages](packages/im-session-pages/README.md) 只读会话详情页 · [artifacts](packages/im-artifacts/README.md) 产物发布与在线预览 · [file-refs](packages/im-file-refs/README.md) 引用路径自动改写 · [file-via-fs](packages/im-file-via-fs/README.md) 宿主机文件回传
- **表达与增强**：[polish](packages/im-polish/README.md) 润色 · [stickers](packages/im-stickers/README.md) 表情库 · [user-names](packages/im-user-names/README.md) 昵称
- **权限与运维**：[panel](packages/im-panel/README.md) Web 面板 · [auth](packages/im-session-auth/README.md) 会话协作与授权框架 · [feishu-project-auth](packages/im-feishu-project-auth/README.md) 飞书项目 (Meegle) OAuth · [whitelist](packages/im-whitelist/README.md) 群/私聊白名单审批 · [auth-open](packages/auth-open/README.md) 环回免鉴权（配合反向代理） · [qq-panel](packages/im-qq-panel/README.md) QQ 菜单

## 飞书部署参考

完整的飞书机器人组装配置（路由 + 流式进度卡 + 折叠状态面板 + 只读详情页 + 产物预览 + 白名单审批 + Caddy 双端口反代与常见调优项）见 [docs/feishu-deployment.md](docs/feishu-deployment.md)。

## 构建

需 Node ≥ 24.9、pnpm 11 与构建好的 `deepseek-harness`（`DSH_HARNESS_ROOT` 或 `../deepseek-harness`）。

```bash
pnpm install && pnpm build
```

[MIT](LICENSE)

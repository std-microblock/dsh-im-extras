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

- **调度**：[dispatch](packages/im-dispatch/README.md) 群路由 · [tasks](packages/im-session-tasks/README.md) 后台任务 · [auto-resume](packages/im-auto-resume/README.md) 续跑
- **交互**：[summary](packages/im-output-summary/README.md) 进度卡 · [card](packages/im-card/README.md) TSX 卡片（飞书/QQ）
- **表达**：[polish](packages/im-polish/README.md) 润色 · [stickers](packages/im-stickers/README.md) 表情库 · [user-names](packages/im-user-names/README.md) 昵称
- **运维**：[panel](packages/im-panel/README.md) Web 面板 · [auth](packages/im-session-auth/README.md) 授权 · [qq-panel](packages/im-qq-panel/README.md) QQ 菜单

## 构建

需 Node ≥ 24.9、pnpm 11 与构建好的 `deepseek-harness`（`DSH_HARNESS_ROOT` 或 `../deepseek-harness`）。

```bash
pnpm install && pnpm build
```

[MIT](LICENSE)

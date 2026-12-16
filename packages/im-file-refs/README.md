# dsh-im-file-refs

拦截出站 IM 消息（`im/publish`，覆盖单次发送与流式更新/收尾的每一帧），自动将模型按习惯生成的本地路径或 `file://` Markdown 链接（在飞书等 IM 客户端中无法点击的死链）重写为可用链接：

1. 位于 `public-root/` 下的文件 → `<pageBaseUrl>/agent-artifacts/<path>`（自动联动 `dsh-im-artifacts` / `dsh-im-session-pages`）；
2. 位于 Git 仓库内的文件 → 自动读取 `.git/config` 与远端分支 SHA，转换为 **GitHub 或 GitLab** 的 `blob` / `tree` 链接并保留 `#L行号`（绝不泄露 remote URL 中携带的凭据）；
3. 其余无法解析的本地路径 → 优雅降级为行内代码 `` `label` ``。

图片（`![alt](src)`）的本地 `src`（裸绝对/相对路径、`~/` 路径、workspace 别名或 `file://` URL）也会被规范化：

1. `public-root/` 下且配置了公开地址的图片 → `<pageBaseUrl>/agent-artifacts/<path>`；
2. 其余本地图片 → 规范化的 `file://` URL，由 `im-file-via-fs` 经挂载执行环境的 `ctx.fs` 读取后交给平台上传。

外部 URL、`data:` / `base64:` 内联图片、`satori:` 内部地址、代码块与行内代码保持原样不动。

## 配置

```yaml
- id: im-file-refs
  name: dsh-im-file-refs
  config:
    workspaceRoot: /home/agent/work
    workspaceAlias: /srv/bot/workspace   # 可选：宿主机映射别名
```

# dsh-im-artifacts

将 Agent 产出的公开目录（`public-root/`）发布为 `/agent-artifacts/<path>`，内置**零外网 CDN 的离线通用文件预览器**（`@file-viewer/*`）以及 `dsh-im-panel` 产物浏览 Tab。

## 能力

- **离线多格式预览**（浏览器访问 `Accept: text/html`）：
  - Markdown（含代码高亮、Mermaid、KaTeX）、代码 / Diff / JSON / YAML / XML / ipynb
  - Office（Word / Excel / PPT 含旧格式与 CSV/TSV）、PDF（PDF.js + CMap + Noto Sans SC + Range 流式读取）
  - 压缩包（ZIP/TAR/GZ/7z/RAR 嵌套预览）、图片 / 音视频、Draw.io / Excalidraw / XMind、SQLite / Parquet / PSD / EPUB / EML
  - `.typ` 自动调用本机 `typst` 编译为 PDF（带 LRU 缓存），支持一键切回 `.typ` 源码
  - `.html` / `.htm` 直接作为网页渲染（支持 `?viewer=1` 进入代码预览）
- **原字节流式读取**：子资源请求（`<img>`/`<script>`/`fetch`）与 `?raw=1` / `?download=1` 原样返回并支持 HTTP `Range` 与 `ETag`；不暴露目录列表（返回 404），防止路径穿越（返回 403）。
- **自动挂载**：装了 [`dsh-im-session-pages`](../im-session-pages/README.md) 时自动挂载到其只读页面端口，无需额外反代端口；也可通过 `port` 独立监听。

## 配置

```yaml
- id: im-artifacts
  name: dsh-im-artifacts
  config:
    publicRoot: /srv/bot/public-root
    baseUrl: https://bot.example.com   # 可选，留空时自动继承 im-session-pages.baseUrl
```

# dsh-im-status-panel

向 [`dsh-im-output-summary`](../im-output-summary/README.md) 流式过程卡片注入底部可折叠「工作过程与控制面板」（`im/streaming-message`），同时激活「跑完收起过程卡 + 另推结果卡」的双卡收尾体验。

## 面板内容

- **触发原因归因**：命中路由规则（带一键删除规则按钮）、话题自动跟进、Router 派发、定时任务、交互卡片回调、重启续跑、`self-notify` 等；
- **会话运行概览**：模型与推理档位、上下文用量、计划模式、待处理队列、任务编号与话题跟进状态、独占/授权信息；
- **交互控制**：收编全局停止按钮（`claimStop`）、展开查看完整后台命令并停止、查看子代理实时调用工具并停止、待办清单、目标暂停/恢复、定时任务暂停/删除；
- **自动联动只读页**：挂载 [`dsh-im-session-pages`](../im-session-pages/README.md) 时自动把面板标题变为 `🔗 查看工作过程` 链接、把子代理变为可点击的详情页链接（带 `?parent=` 返回上级）；未挂载只读页时自动以纯文本 `📊 工作过程` 独立运行，不产生死链。

## 配置

```yaml
- id: im-status-panel
  name: dsh-im-status-panel
  config:
    enabled: true
    linkPages: true
```

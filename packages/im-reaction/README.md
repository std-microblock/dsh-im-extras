# dsh-im-reaction

收到触发消息时自动在原消息上打一个「工作中」emoji reaction，轮次结束自动撤回——群里不用点开任何链接也知道机器人正在处理哪条消息。

## 配置

```yaml
- id: im-reaction
  name: dsh-im-reaction
  config:
    enabled: true
    emoji: Typing   # 飞书表情目录 id，如 Typing / OnIt / THINKING
```

- 仅对拥有可写 home 绑定的会话触发（`im-dispatch` 的只读 Router 不打，后台任务 Worker 打）；
- 即使轮次在平台确认 reaction 前就已经结束，回执到达后也会立刻撤回；
- 平台不支持 `createReaction` / `deleteReaction` 时只记录 warn，不影响正常回复。

# dsh-im-whitelist

Chat and DM whitelist access control for DSH IM bots, with interactive Feishu approval cards, admin-only approve/reject/revoke, durable audit trail, per-chat usage statistics, and an operator panel tab (`dsh-im-panel`).

## Features

- **Inbound & outbound gates**: silently drops unaddressed messages in non-whitelisted chats, replies with a one-click request card when `@bot` / DM'd, and optionally drops session-originated `im/before-send` messages to non-whitelisted chats.
- **Interactive approval workflow**: clicking "申请加入白名单" posts an approval card into the configured `approvalChat`; admins click "同意授权" / "拒绝授权" / "撤销权限 (Revoke)" with in-place card edits across restarts.
- **Operator panel tab**: mounts a「白名单权限」tab in `dsh-im-panel` to add/revoke chats, approve/reject requests, manage admins, inspect per-chat sessions and 7-day usage metrics, and review the audit log.

## Configuration (`cordis.patch.yml`)

```yaml
- id: im-whitelist
  name: dsh-im-whitelist
  config:
    enabled: true
    botId: ""
    approvalChat: oc_xxxxxxxxxxxxxxxx
    approvalChatName: 审批群
    agentName: My IM Bot
    noticeDescription: ""
    defaultAllowedChats:
      - oc_xxxxxxxxxxxxxxxx
    admins: []
    storageDomain: im_whitelist
```

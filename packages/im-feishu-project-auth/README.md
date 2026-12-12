# dsh-im-feishu-project-auth

Feishu Project (Meegle) OAuth 2.0 Device Code capability provider for `dsh-im-session-auth`.

Registers the `feishu-project` capability with `ctx.imAuth`. When an agent requests `feishu-project` access on a session:

1. If the granting user already has a valid (or refreshable) token stored in `feishu_project_auth`, the grant activates immediately.
2. Otherwise, the bot sends the user a proactive direct-message Feishu login card using RFC 8628 Device Authorization Grant (`/.well-known/oauth-authorization-server` + Dynamic Client Registration), polls in the background, updates the DM card in place on completion, and resumes the group session automatically.
3. Injects `MEEGLE_HOST`, `MEEGLE_USER_ACCESS_TOKEN`, `MEEGLE_NO_UPDATE_CHECK=1`, and `MEEGLE_TELEMETRY=disabled` into the session's command environment so `meegle` CLI works seamlessly.

## Configuration (`cordis.patch.yml`)

```yaml
- id: feishu-project-auth
  name: dsh-im-feishu-project-auth
  config:
    host: project.feishu.cn
    clientName: dsh-feishu-project-auth
```

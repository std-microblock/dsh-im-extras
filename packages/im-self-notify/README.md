# dsh-im-self-notify

Adds the `self_notify_link` tool and loopback callback HTTP endpoints (`/self-notify/<handle>`) to a DSH IM deployment.

An agent session can mint a 22-character unguessable handle and pass the loopback URL to a detached script, cron job, or local webhook to:

1. **Notify** (`POST /self-notify/<handle>`) — wake an idle session or inject a `[SELF-NOTIFY]` notice into the next step of a running session (rate-limited per session, idempotency-key deduplicated).
2. **Upsert session** (`POST /self-notify/<handle>/sessions/upsert`) — create a new hosted IM session for a stable `key`, or steer a follow-up message into an existing session and optionally move it across chats/threads.
3. **Send message / card** (`POST /self-notify/<handle>/messages`) — publish a Markdown message or interactive `dsh-im-card` into an admitted writable chat/thread, optionally creating a new thread (`createThread: true`) and returning `threadId` / `messageId`.

Handles and key-addressed session mappings persist across restarts via `ctx.storageDomain`.

## Configuration (`cordis.patch.yml`)

```yaml
- id: im-self-notify
  name: dsh-im-self-notify
  config:
    enabled: true
    baseUrl: http://127.0.0.1:3241
    maxBytes: 65536
    minIntervalSeconds: 60
    storageDomain: im_self_notify
```

| Field | Default | Description |
| --- | --- | --- |
| `enabled` | `true` | Enable the tool, endpoints, and worker prompt guidance. |
| `baseUrl` | `http://127.0.0.1:3241` | Origin embedded into minted callback URLs (typically the loopback Web GUI port). |
| `maxBytes` | `65536` | Maximum accepted request body size in bytes. |
| `minIntervalSeconds` | `60` | Minimum interval between two notify deliveries to the same session. |
| `storageDomain` | `im_self_notify` | Storage domain name used with `ctx.storageDomain`. |

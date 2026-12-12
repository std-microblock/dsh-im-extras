# dsh-auth-open

An authentication provider that turns off the harness's browser credential exchange, for a deployment whose only entrance is loopback or a reverse proxy in front of it.

## Configuration

No configuration. Mounting the row is the switch; removing it restores the harness's own token and Cookie authentication.

```yaml
- id: auth-open
  name: dsh-auth-open
```

## Security boundary

Connection still enforces its Host/Origin trust fence (`trustedHosts`, bind address, loopback) before any authentication provider runs, so DNS-rebinding and cross-site requests are still refused with 403. Keep `webserver.host` bound to `127.0.0.1` and put authentication (e.g. Caddy / Nginx basic auth) on the public reverse proxy for the complete GUI.

When paired with [`dsh-im-session-pages`](../im-session-pages/README.md), `dsh-auth-open` lets the read-only session page origin forward `/api/remote.mux` WebSocket upgrades to the complete GUI without issuing browser credentials to readers.

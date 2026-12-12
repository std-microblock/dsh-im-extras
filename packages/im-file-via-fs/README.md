# dsh-im-file-via-fs

Routes `file:` URL fetches on `im-http` through `ctx.fs` (such as an isolated execution environment mounted by `dsh-plugin-environments`) instead of reading the harness host's local filesystem directly.

## Configuration

```yaml
- id: im-file-via-fs
  name: dsh-im-file-via-fs
  config:
    allowHostDirs: []    # optional trusted host asset directories, e.g. $DSH_HOME/im-stickers
    maxBytes: 33554432   # 32 MiB
```

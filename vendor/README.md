# Vendored packages

Packed builds of packages that aren't on a registry yet. Don't edit them here: change the source repo and repack.

| File | Source |
|---|---|
| `backbeat-core-0.1.0.tgz` | `vbhvx/backbeat` at `b3ae5db`, `packages/core` |
| `backbeat-knock-0.1.0.tgz` | `vbhvx/backbeat` at `b3ae5db`, `packages/knock` |

To update, bump the version in the source package so npm sees a change, then:

```bash
# in a clone of https://github.com/vbhvx/backbeat
npm ci && npm run build:libs
npm pack -w @backbeat/core -w @backbeat/knock --pack-destination <this folder>
# in this repo
npm install ./vendor/backbeat-core-<version>.tgz ./vendor/backbeat-knock-<version>.tgz
```

Delete the old tarball afterwards. Once the packages are published, replace the `file:vendor/...` entries in `package.json` with versions and remove this folder.

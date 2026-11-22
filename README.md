# t4-code

T4 Code: a terminal coding agent for every provider, with chats saved as JSON in the folder you
open it in. See [apps/t4/README.md](apps/t4/README.md) for how to use it.

| Folder | What |
|---|---|
| `apps/t4/` | T4 Code itself: engine, session files, terminal screen |
| `vendor/t3code/` | The parts of T3 Code that T4 reuses (provider drivers and their support code). Generated; see below. |
| `scripts/vendor-t3.ts` | Copies those parts from a T3 Code checkout |
| `patches/` | T3's fixes for two provider SDKs, applied by pnpm |
| `release/` | Built releases (not committed) |

## Develop

```sh
pnpm install
pnpm --filter t4-code build        # bundle to apps/t4/dist/t4.mjs (needs Bun)
pnpm --filter t4-code start        # run it
pnpm --filter t4-code typecheck
bun apps/t4/scripts/release.ts     # release/t4-code-v<version>-<os>-<arch>.tar.gz
```

T4 runs on Node: T3's provider code uses Node-only modules. Bun is used only to bundle.

## The vendored T3 code

T4 does not reimplement providers. T3 Code (MIT) already has drivers for each of them behind one
interface, so `scripts/vendor-t3.ts` copies them in:

- It starts from T3's provider registry and drivers in `apps/server/src`, follows every import,
  and copies the files it reaches into `vendor/t3code/server/src` at the same paths.
- It copies the workspace packages those files use (`contracts`, `shared`, `provider-*`,
  `effect-acp`, `effect-codex-app-server`, …) into `vendor/t3code/packages`.
- Files in `vendor/t3code/overrides/` replace their T3 originals. They cut T3's database, sync,
  self-update and source control code out of the import graph.
- It writes `pnpm-workspace.yaml` with T3's pinned versions, patches and overrides for the
  packages T4 installs.

`vendor/t3code/VENDORED.md` records the T3 release the copy came from. To update, check out a
newer T3 Code release next to this repo and run `bun scripts/vendor-t3.ts <path>`, then
`pnpm install`. Never edit files under `vendor/t3code/server` or `vendor/t3code/packages` by hand.

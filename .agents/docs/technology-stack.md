# Technology stack

Why these tools over the defaults they displaced.

- **TypeScript 7 (`typescript@^7`)** — Go-native compiler, ~10× faster typecheck than TS 6; GA 2026-07-08. Caveat: no stable programmatic API yet, so anything invoking the tsc API breaks.
- **tsdown (Rolldown/Oxc)** — library bundler chosen over tsup; ESM-only output + d.ts. Its default dts path (rolldown-plugin-dts) calls the tsc API, which fails under TS 7 → **`dts: { oxc: true }` is required** (learned the hard way: `useCaseSensitiveFileNames` TypeError).
- **oxlint / oxfmt** — lint/format, Rust-fast, zero config churn.
- **vitest** — unit tests for the pure data layer (no DOM needed).
- **pnpm workspace (pnpm 11)** — root = library, `docs/` = docs app. pnpm 11 gotchas already paid for: settings moved out of package.json into `pnpm-workspace.yaml`, and `onlyBuiltDependencies` was **replaced by `allowBuilds`** (map form: `allowBuilds: { esbuild: true }`); the old key is silently ignored and every script dies with `ERR_PNPM_IGNORED_BUILDS` in the pre-run deps check.
- **Nuxt 4.5 for docs** — SPA mode (`ssr: false`, no hydration concerns for Pixi) with `future: { compatibilityVersion: 5 }` to pre-adopt Nuxt 5 behavior. Lock 4.5+: 4.4.x had an SPA dev-server IPC regression (nuxt#34957).
- **pixi.js ^8 as peerDependency** — consumers bring their own Pixi; only v8 is supported, by design.

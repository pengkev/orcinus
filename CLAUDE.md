# orca

The harness: a small core plus plugins. Read `README.md` first. Bun + TypeScript; use `bun` for everything
(`bun test`, `bun run check`, `bun run lint`, `bun src/cli/main.ts`), run from the repository root. No Node, npm or
vite. The binary is `orca`; this was `orca2` under `v2/` until v1 was removed.

Rules:
- Every relative import stays inside the repository (`src/independence.test.ts`).
- Home is `~/.orca` (`ORCA_HOME` overrides it); tests always get a temporary `ORCA_HOME` (the preload). Never touch
  the real home in tests or validation: installation, `orca pull` and `bun run migrate-home` are checked against
  temporary homes only (`migrate-home --dry-run --home <tmp>`).
- Types: required fields with `null`, empty lists or unions, not optional `?` fields, in new code.
- TypeScript: no `any`, `as` casts or `!` (use `unknown` and check it); `type`, never `interface`; outside data is
  parsed with Zod; explicit checks (`count > 0`, `x !== null`), never truthiness; every promise awaited or handled;
  every `switch` over a union covers all cases; no comments (`@ts-ignore`, `@ts-expect-error` and `eslint-disable`
  included; inline ESLint config is off). Expected failures return the one `Result` (`src/config/result.ts`:
  `ok`/`fail`) instead of throwing. The gate is `tsc --noEmit && eslint . --max-warnings 0 && bun test`; never
  weaken `tsconfig.json`, `eslint.config.ts` or the `package.json` scripts to pass it.
- `typescript` is aliased to TypeScript 6 (`@typescript/typescript6`) so `tsc` and typescript-eslint share it.
- Layers point down: config < api < core < tui · cli. No plugin lives in this repository: plugins are the user's,
  in `~/.orca/plugins/` (or a trusted folder's `.orca/plugins/`), and import orca only through `orca/plugin`
  (`src/core/plugins/api.ts`, provided at load by `src/core/plugins/modules.ts`; `orca2/plugin` and
  `orca2/plugin/testing` stay registered there as deprecated aliases for plugins written for orca2). What a plugin
  needs from the core is exported there.
- Keep tool descriptions and role prompts stable (the prompt cache depends on them); plugin prompt lines too.
- A new slot or hook goes into `src/core/plugins/types.ts`, the `orca-plugin` skill and the example plugin
  (`src/test/plugins/example`, a test fixture) together.
- `install.sh` clones the app into `~/.orca/.runtime/app` and runs `bun run install:local`, which builds
  `dist/orca` and installs `~/.local/bin/orca` atomically with a receipt (`src/core/install/installation.ts`).
  `src/cli/scripts/` holds the run-and-exit scripts: `build.ts`, `install.ts`, `pull.ts`, `clean.ts` and
  `migrate-home.ts` (the one-off `~/.orca2` → `~/.orca` cutover; it never runs at startup).

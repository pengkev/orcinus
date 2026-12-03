# orca

The harness: a small core plus plugins. `README.md` is for users; developer notes live here. Bun + TypeScript; use
`bun` for everything (`bun test`, `bun run check`, `bun run lint`, `bun src/cli/main.ts`), run from the repository
root. No Node, npm or vite. The binary is `orca`; this was `orca2` under `v2/` until v1 was removed.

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
- A new manifest section or core event goes into `src/core/host/manifest.ts` / `src/core/host/api.ts`, the
  `orca-plugin` skill and the example plugin (`src/test/plugins/example-host`, plugin.json + main.ts, a test fixture)
  together. The older shape (`src/core/plugins/types.ts`, fixture `src/test/plugins/example`) is kept loading through
  the host's legacy adapter (`src/core/host/legacy.ts`, which derives a manifest from it); change it only to keep
  existing plugins working.
- `install.sh` clones the app into `~/.orca/.runtime/app` and runs `bun run install:local`, which builds
  `dist/orca` and installs `~/.local/bin/orca` atomically with a receipt (`src/core/install/installation.ts`).
  `src/cli/scripts/` holds the run-and-exit scripts: `build.ts`, `install.ts`, `pull.ts`, `clean.ts` and
  `migrate-home.ts` (the one-off `~/.orca2` → `~/.orca` cutover; it never runs at startup).

From a checkout:

```bash
bun install
bun run install:local                  # build dist/orca and install ~/.local/bin/orca
bun src/cli/main.ts login anthropic personal    # or openai personal; --import copies an existing Claude Code / Codex login
bun src/cli/main.ts                    # TUI for the current folder's conversation (bun run dev)
bun src/cli/main.ts -p "task" --json   # headless: every event as JSON lines
bun run check && bun run lint && bun test
```

`orca pull` fast-forwards the clone to origin/main, rebuilds, reinstalls and hands running daemons over;
`orca clean --preview` lists leftover storage (`orca clean` removes it after asking).

Coming from orca2 (home `~/.orca2`, binary `orca2`): stop every orca2 chat and agent, then `bun run migrate-home
--dry-run` and `bun run migrate-home`. It renames `~/.orca2` to `~/.orca` only when `~/.orca` does not exist,
rewrites the stored absolute `~/.orca2/…` paths (`meta.json`, `runs/*.json`, plugin data JSON, `bubble.json`,
transcripts, `spans.jsonl`, `archive.sqlite` text) and runs `git worktree repair` in each worktree. Then build from
the moved clone (`cd ~/.orca/.runtime/app && git pull --ff-only origin main && bun install --frozen-lockfile && bun
run install:local`; an old `orca2 pull` builds from `v2/` and cannot) and remove `~/.local/bin/orca2` by hand. A
folder's `.orca2/plugins/` is still read (deprecated) while it has no `.orca/plugins/`.

What the core is:
- One agent loop (`src/core/loop/agent.ts`) for the orchestrator, workers and plugin bundles: inbox → model → tools
  (through plugin hooks) → inbox, until the model stops and nothing new arrived. Enter queues input as steer (read
  after the current tool batch), Tab while busy as follow-up.
- The orchestrator daemon (`src/core/daemon/`): one process per conversation runs every orchestrator turn and an
  exit watchdog, and supervises the plugin host; TUIs and `orca msg` only read files and write the inbox.
- The plugin host (`src/core/host/`): one `orca host --conversation <id>` process per conversation is the only
  importer of plugin code. It reads `plugin.json` manifests (or derives one from an `index.ts` plugin), activates
  plugins lazily and serves tools, hooks (`core/tool.before` fails closed when it is down), tabs, status counts,
  commands, events and boxes (stored as fixed parts), watchers/timers, memory, retention and runners over a JSON-lines
  Unix socket (`conversations/<id>/host/sock`, or `$TMPDIR/orca-<hash>.sock` when that path is too long). Agents,
  the daemon, the TUI and the CLI get the registry and call it through `src/core/host/client.ts`/`remote.ts`;
  `orca reload` restarts only the host. Test runs (a `*.test.ts` entry or registered builtins) serve the same host
  in-process; `ORCA_HOST=process|inprocess` forces one.
- Deleting a chat (`removeConversation`, `src/core/lifecycle.ts`) first writes `conversations/<id>/deleting`. From
  then on the chat is in no list and gets no message, daemon, reload or TUI switch (`listConversations`, `say`,
  `ensureDaemon`, `runDaemon`, `reloadDaemon`), while `readConversation` still serves the plugins' `remove` hooks (run in the plugin host, which is then stopped and its socket removed). A
  delete that stops halfway stays hidden; `orca delete --conversation <id>` (or `orca clean`) finishes it.
- The plain runner (`src/core/runner/`): agents are detached child processes with a log and a run record
  (`runs/<agent>.json`); workers in a Git checkout get a worktree under `~/.orca/worktrees/`. Runner plugins (tmux,
  rex) start agents through the core's `launchCommand`; `/mux` saves the choice as `runner` in config.toml.
- Started once: an agent process holds the storage lock `runs/<agent>.holder` while it runs, and a second process
  for the same agent exits with 70. A run record changes only under `runs/<agent>.json.lock`; the launcher adds the
  runner's handle, the agent its own pid, and a process writes only the record whose `run` id it was started with
  (`updateOwnRun`). A daemon start holds `daemon/starting` (`ensureDaemon`): other callers wait for it instead of
  launching, a dead owner's marker is taken over, and a live owner gives its start up after 120 s. A plugin host start is
  claimed the same way (`host/starting`): one caller spawns `orca host`, the others wait for its socket; the host
  itself serves only while it holds `host/lock`, and writes `host/sock.path` atomically after it listens. A start
  waits while the host process lives (120 s at most, then it is killed) and a failed start is not repeated for 3 s.
  Host calls have deadlines (`HOST_LIMITS` in `src/core/host/client.ts`: 45 s for hooks and reads, none for tools
  and commands); a host that answers nothing for 30 s while a call waits is killed and the next call starts a new
  one; a host of another build is stopped only by a client that started after it; hooks other than `tool.after`
  and reads are asked again when the host restarted mid-call; the host exits when its `meta.json` is gone.
- Accounts (`src/api/auth/`): a named account is `<provider>:<name>`. Subscriptions (Claude, Codex OAuth) and API
  keys (`orca login openrouter|openai|anthropic <name> --key`; `src/api/auth/api-keys.ts`, stored 0600 under
  `.runtime/auth/api-keys/<provider>/`, checked once on save). `orca login openrouter <name>` gets that key through
  OpenRouter's OAuth PKCE flow (`loginOpenRouter`, sharing `loginOAuth`'s callback server; it overwrites the same
  file). All share `/accounts`, `/model` and the
  per-provider selection in config.toml (`account`, `openaiAccount`, `openrouterAccount`). The model picks the
  provider (`providerFor`): `claude*` Anthropic, ids with a `/` OpenRouter, the rest OpenAI. Anthropic keys use the
  native Messages client, OpenAI keys the Responses API on api.openai.com, OpenRouter Chat Completions
  (`src/api/openrouter.ts`).
- Memory: workers compact in the foreground at 90% of the window; the orchestrator keeps background rolling memory
  from 25% (~50k verbatim tail). Everything compaction replaces is archived in `archive.sqlite`; `memory search`
  finds it. Bubbles share memory nodes, notebook pages, behavior lines and plugin switches.
- Spans: model requests, tool calls, waits, launches and compactions go to the conversation's `spans.jsonl`
  (`orca spans`). The 12 tools: `bash`, `read`, `write`, `edit` (orchestrator: `read` only), `subagent`, `inbox`,
  `memory`, `notebook`, `behavior`, `skill`, `web_search`, `mcp`.
- The composer is one `TextInput` (`src/tui/components/text-input.ts`; pure model `editor.ts`, `undo.ts`).
  `ORCA_KEYLOG=/tmp/orca-keys.log bun run dev` logs what each key delivers. Terminal notifications (OSC 9/99/777,
  7501 tab status, 9;4 progress) are written only by the visible TUI through OpenTUI's `NativeSession.write`.

Layout: `src/config` (paths, config.toml, state.sqlite, usage.jsonl), `src/api` (providers, accounts, OAuth),
`src/core` (transcript, inbox, bubbles, archive, images, `loop/`, `tools/`, `plugins/`, `runner/`, `daemon/`,
session, headless, trust, knowledge), `src/tui` (OpenTUI view, app shell, work page), `src/cli`, `src/test` (shared
fixtures), `skills/` (shipped with orca). Home: `config.toml`, `mcp.json`, `usage.jsonl`, `archive.sqlite`,
`plugins/`, `skills/`, `global/<plugin>/`, `bubbles/<id>/`, `conversations/<id>/{meta.json, transcript/, inbox/,
runs/, logs/, daemon/, host/, data/, images/}`, `worktrees/<conversation>/<branch>`, `.runtime/`.

Tests: `bunfig.toml` preloads a temporary `ORCA_HOME` for every test file. `ORCA_SCRIPTED=<folder>` swaps the model
for scripted replies (`<folder>/<agent>.json`) so tests can cross processes (`src/core/e2e.test.ts`), and
`ORCA_SELF` names the argv that runs orca itself.

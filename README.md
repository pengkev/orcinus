# orca

orca: a small core harness plus plugins. Binary `orca`, home `~/.orca` (`ORCA_HOME` overrides it; tests always set a
temporary one). This was `orca2` (home `~/.orca2`, under `v2/` beside the old v1 harness); v1 is gone and the v2
tree is now the repository root.

Coming from orca2: stop every orca2 chat and agent, then run `bun run migrate-home --dry-run` and `bun run
migrate-home` from a checkout. It renames `~/.orca2` to `~/.orca` only when `~/.orca` does not exist, rewrites the
absolute `~/.orca2/…` paths stored in its records (conversation `meta.json`, `runs/*.json`, plugin data JSON such as
`data/processes/*.json`, `bubble.json`, transcripts and `spans.jsonl`, and the `archive.sqlite` text), and runs
`git worktree repair` in each worktree under `~/.orca/worktrees/`. It never runs on its own at startup. Then build
the `orca` binary from the moved clone (`cd ~/.orca/.runtime/app && git pull --ff-only origin main && bun install
--frozen-lockfile && bun run install:local`; an old `orca2 pull` cannot, it builds from `v2/`) and remove
`~/.local/bin/orca2` by hand. A folder's own plugins now live in `.orca/plugins/`; an old `.orca2/plugins/` is still read
(deprecated) while the folder has no `.orca/plugins/`.

Install (a dedicated clone in `~/.orca/.runtime/app`, the compiled binary in `~/.local/bin/orca`), then update and
tidy up:

```bash
curl -fsSL https://raw.githubusercontent.com/wabarurse/orca/main/install.sh | sh
orca pull                 # fast-forward the clone to origin/main, rebuild, reinstall, hand running daemons over
orca clean --preview      # list leftover storage; orca clean removes it after asking (--yes skips, --json for scripts)
```

From a checkout instead:

```bash
bun install
bun run install:local                        # build dist/orca and install it to ~/.local/bin/orca
bun src/cli/main.ts login anthropic          # or openai; --import copies an existing Claude Code / Codex login
bun src/cli/main.ts                          # TUI for the current folder's conversation
bun src/cli/main.ts -p "fix the failing test" --json
bun run check && bun run lint && bun test
```

## What the core is

- **One agent loop** (`src/core/loop/agent.ts`) for the orchestrator, workers and plugin bundles: inbox →
  model → tools (through plugin hooks) → inbox, until the model stops and nothing new arrived.
- **Input**: Enter queues input as *steer* (read after the current tool batch); Tab while busy queues it as
  *follow-up* (read once the work is done); Esc takes the newest queued message back into the composer.
- **Stopping and quitting**: Ctrl+C (or `/stop`) stops the orchestrator's running turn in this chat; agents keep
  running. A second Ctrl+C within 2 seconds (or `/kill`) stops every running subagent of the chats open in this orca
  (as `subagent stop` does: their runs read `stopped`), cancels an orchestrator turn that is running in them, then
  quits; after 2 seconds the next Ctrl+C counts as a first one again. `/close` (or `/quit`) quits and leaves the
  daemon and subagents running. Either way each chat's orchestrator daemon stays up (idle after `/kill`) and the next
  orca picks it up; `orca daemon stop` shuts it down. `/close-tab` closes only the chat's tab. Ctrl+D quits no more. A command that takes no arguments runs only when
  it is alone in the composer: `/kill now` does nothing but say `/kill takes no arguments`, and keeps the draft.
- **Composer history**: Up/Down recall earlier input, messages and slash commands alike, only while the composer is
  empty or still shows an unedited recalled entry; over typed text they only move the cursor and never replace it.
  Down past the newest empties the composer again. Kept per
  conversation in `conversations/<id>/input-history.json`, the newest 500, consecutive repeats once.
- **Composer editing**: the composer is a `TextInput` (`src/tui/components/text-input.ts`, see
  [Editing keys](#editing-keys)) that edits like a native macOS text field: word and line movement, selection,
  undo/redo, copy/cut/paste and mouse selection.
- **`/clear-chat`** empties the chat view of the open tab, nothing else: the transcript, the agent's context, memory
  and tasks stay, new messages show as usual, and a restart (or reopening orca) shows the cleared lines again.
- **The orchestrator daemon** (`src/core/daemon/`): one process per conversation runs every orchestrator turn,
  the plugins' background watchers and an exit watchdog. TUIs and `orca msg` only read files and write the inbox.
- **The plain runner** (`src/core/runner/`): agents are detached child processes with a log file each and a run
  record (`runs/<agent>.json`). Workers in a Git checkout get a worktree under `~/.orca/worktrees/`.
  Runner plugins (tmux, rex) add windows you can watch; every runner starts the agent through the core's launch
  command (`launchCommand`: the environment in a private self-deleting file, output teed to the log). `/mux` in the
  TUI lists plain and every enabled runner plugin and saves the choice as `runner` in config.toml.
- **Memory**: workers compact in the foreground at 90% of the window; the orchestrator keeps background rolling
  memory from 25% (small model, ~50k verbatim tail, the newest exchange always whole). Everything compaction
  replaces is archived in `archive.sqlite` first, and `memory search` finds it.
- **Bubbles**: conversations that share memory nodes, notebook pages, behavior lines and plugin switches. A bubble's
  folder is its home, not a limit: the bubble picker (new chat, Ctrl+N, the Bubbles tab) lists the bubbles whose
  folder holds the chat's folder first, then every other bubble labelled with its folder, and any of them can be joined.
  `orca bubble merge <from> <into> [--dry-run] [--force]` merges two bubbles (CLI only): memory nodes with distinct
  ids are copied, same-id nodes get the union of their dated entries (duplicates dropped, current/retired kept, by date;
  `<into>`'s title and summary win) and INDEX.md is rebuilt; `<from>`'s notebook pages (archived ones too) are added,
  a clashing page id gets a new id and memory references to it are rewritten; behavior lines are unioned without
  duplicates, and a union over the 20-line cap fails before writing and lists the lines (`--force` keeps `<into>`'s
  lines first and drops the rest); `<from>`'s chats move to `<into>`; plugin switches are unioned with `<into>` winning;
  `<from>`'s plugin data files that `<into>` lacks are copied, clashes listed and skipped. It refuses while either
  bubble's chats run an orchestrator or agent (an open TUI with none running is not detected). `--dry-run` prints the
  plan without writing. `<from>` is kept, renamed "`<name>` (merged into `<into>`)" with no chats, until
  `orca bubble remove <name|id>` (which refuses a bubble that still has chats) deletes it.
- **Headless**: `orca -p "task"` runs the orchestrator in-process until its subagents finish and prints the answer;
  `--json` prints every event (start, input, text, tool_start, tool_end, notice, usage, span_start, span_end, end) as JSON lines.
- **Spans**: every model request, tool call, wait (for a worker, for input), worker launch, blocking compaction and
  request preparation is appended to the conversation's `spans.jsonl` (never model-visible); the TUI's activity line
  names the open one with its elapsed time, and `orca spans [conversation] [--json]` breaks the wall time down.
- **Project trust**: every folder is trusted, with no question asked. `orca untrust [folder]` (or `/trust` and
  `orca trust` to undo it) keeps a folder's AGENTS.md/CLAUDE.md, skills and `.orca/plugins/` out of its agents.

### The 12 tools

`bash`, `read`, `write`, `edit` (the orchestrator gets `read` only), `subagent` (spawn a bundle on a branch, list,
stop, siblings), `inbox` (messages only), `memory` (the bubble's tree; `search` also covers archived messages),
`notebook`, `behavior` (user-wide and per-bubble preferences; explicit lines must trace to a real user message),
`skill`, `web_search`, `mcp`.

The old `context` tool (the working brief) is gone. What the brief held is kept elsewhere: the goal, decisions and
usable results (with their locations) are what the rolling summary is asked to keep first; the user's latest
messages stay in the verbatim tail (`rolling.test.ts` checks both); sections a plugin keeps (a task list) are
rendered verbatim beside the summary. `runtime` became `subagent list`; `history` and `task search_history` became
`memory search`.

## Editing keys

The composer and every prompt that asks for text (rename, new bubble) use one input component,
`TextInput` in `src/tui/components/text-input.ts`; its pure model is `editor.ts` (keys → edits, layout) and
`undo.ts`. Only the focused input takes editing keys: the composer is focused by default, a picker, confirmation,
text prompt or work page takes focus while it is open and gives it back when it closes, and a click in the composer
focuses it (closing an open picker or confirmation, like Esc).

| Key | Action | Needs |
| --- | --- | --- |
| ←/→, Home/End | character / line start, end | — |
| ⌥←/⌥→ (also ESC b / ESC f), Ctrl+←/→ | word left / right | ⌥: Option sends Esc/Alt (below) |
| ⌘←/⌘→, Ctrl+A / Ctrl+E | line start / end (Ctrl+A opens Agents when the composer is empty) | ⌘: kitty keyboard or a mapping |
| ⌘↑/⌘↓, Ctrl+Home/End | start / end of the message | ⌘: kitty keyboard |
| ↑/↓ | previous / next row, keeping the column; on the first / last row, to the start / end; input history only from an empty composer | — |
| Shift + any move above (⇧⌥ word, ⇧⌘ line/message, ⇧↑/↓ row) | extend the selection | as the move |
| ⌘A, also ⌘⇧A, Ctrl+⇧A or ⌥A | select all text in the input (not the screen) | ⌘A: kitty keyboard, and the terminal must not take ⌘A; Ctrl+⇧A: kitty keyboard; ⌥A: Option as Alt |
| typing, paste, Backspace, Delete with a selection | replace / remove the selection; an arrow collapses it | — |
| Backspace / Delete (Fn+Delete) | delete a character back / forward; Ctrl+D forward too | — |
| ⌥Backspace, Ctrl+W, Ctrl+Backspace / ⌥Delete (also ESC d) | delete a word back / forward | ⌥: Option as Esc/Alt |
| ⌘Backspace, Ctrl+U / ⌘Delete, Ctrl+K | delete to line start / end | ⌘: kitty keyboard or a mapping |
| ⌘Z / ⌘⇧Z, Ctrl+Z / Ctrl+⇧Z or Ctrl+Y | undo / redo (typing undoes a word at a time) | ⌘ and Ctrl+⇧: kitty keyboard |
| ⌘C / ⌘X / ⌘V | copy / cut the selection, paste text (pbcopy/pbpaste, wl-copy/xclip; OSC 52 when no clipboard tool works) | kitty keyboard, and the terminal must not take the key |
| Enter / Shift+Enter, Alt+Enter, Ctrl+J | send / new line | Shift+Enter: kitty keyboard |
| click, drag, double-click, triple-click | place the cursor, select, select a word, select the line | mouse reporting |

Ctrl+C stops the turn and a second Ctrl+C stops every agent and quits; Ctrl+H/Ctrl+L switch chats (⌥←/→ moves by word now). Your terminal's own
paste (⌘V in most terminals) arrives as a bracketed paste and is inserted as text, cleaned of control characters.

What the terminal must deliver: orca turns on the kitty keyboard protocol (disambiguate + alternate keys) through
OpenTUI, so a terminal that speaks it sends ⌘ as the *super* modifier and Shift+Enter, Ctrl+⇧Z apart from their plain
keys. A terminal without it never sends ⌘: use the Ctrl/Home/End equivalents in the table. Terminal shortcuts win
over the app: a ⌘ key the terminal binds itself (⌘A select all, ⌘C copy, ⌘V paste) never reaches orca.

- **Ghostty**: speaks the kitty protocol. Its defaults already map ⌘←/⌘→ to Ctrl+A/Ctrl+E, ⌘Backspace to Ctrl+U
  and ⌥←/⌥→ to ESC b/ESC f, which orca reads as above. For ⌥Backspace/⌥Delete set `macos-option-as-alt = true`.
  ⌘A is Ghostty's own select-all: add `keybind = cmd+a=unbind` to send it to orca (or `keybind = cmd+a=csi:97;9u`).
  ⌘Z, ⌘⇧Z, ⌘↑/⌘↓ need no setting unless you bound them.
- **iTerm2**: Settings → Profiles → Keys → Key Mappings → Presets → *Natural Text Editing* (⌘←/→, ⌥←/→,
  ⌥Backspace, ⌘Backspace), and Left Option key → *Esc+*. For the other ⌘ keys turn on *Report keys using CSI u* /
  let apps change how keys are reported (kitty protocol), and map ⌘A to *Send Escape Sequence* `[97;9u` since ⌘A is
  iTerm2's select all.
- **Terminal.app**: no kitty protocol and no ⌘ keys reach programs. ⌥←/⌥→ send ESC b/ESC f by default; turn on
  Settings → Profiles → Keyboard → *Use Option as Meta key* for ⌥Backspace/⌥Delete. Use Home/End, Ctrl+A/Ctrl+E,
  Ctrl+U/Ctrl+K, Ctrl+Z/Ctrl+Y and Shift+arrows instead of the ⌘ keys; select all is not available.
- **Rex**: speaks the kitty keyboard protocol (orca gets flags 5), and with it sends every ⌘ key orca uses:
  ⌘A arrives as `CSI 97;9u`, ⌘Z `CSI 122;9u`, ⌘⇧Z `CSI 122;10u`, ⌘← `CSI 1;9D`, ⌘Backspace `CSI 127;9u`,
  ⌥← `CSI 1;3D`, Ctrl+⇧A `CSI 97;6u`. A ⌘A pressed on the keyboard is taken by the Rex macOS app
  before any key binding (⌘⇧A, which no menu item uses, does arrive). To hand ⌘A to the terminal, remove Rex's
  own ⌘A: Settings → Shortcuts, search `cmd+a`, remove it from *Select All in Pane*; if a menu still owns it,
  move the menu's key equivalent with `defaults write com.superlogical.rex NSUserKeyEquivalents -dict-add
  "Select All in Pane" "@~^a"` (and the same for `"Select All"`) and restart Rex. `rex.bind("cmd+a",
  "pane.send_key", { key = "cmd+a" })` in `~/.config/rex/init.lua` alone is not enough. Meanwhile ⌘⇧A or Ctrl+⇧A
  select all in the composer.

To see what a key really delivers, start orca with a key log (it records every key, so delete it after):
`ORCA_KEYLOG=/tmp/orca-keys.log bun run dev`, press the key, then `cat /tmp/orca-keys.log`. Each key gives a
`key raw=…` line (the bytes and modifiers OpenTUI decoded), an `app …` line and a `composer took|left …` line;
the first line shows the terminal and kitty keyboard flags. No line for a key means the terminal kept it.

## Terminal notifications

orca tells the terminal what it is doing the way Claude Code does, so Rex, Ghostty, iTerm2, WezTerm and kitty show
desktop notifications and tab status for it. Only the visible TUI writes these, never a daemon or an agent, and they go
through OpenTUI's own output queue (`NativeSession.write`), so they never land inside a frame.

- **Desktop notifications** (title `orca`, body `<chat>: <gist>` as one plain line of at most 200 characters, with
  escapes and control characters removed): when a turn of an open chat ends (the first paragraph of the reply, or
  `turn failed: …`), when the chat's open questions go up (a plugin count with id `questions`, so the questions
  plugin's Questions tab), and when a plugin's background notice reaches the orchestrator (pr-watch's merged, closed,
  conflict or failing-check notices, say). Questions and notices are watched in the chat on screen; turn ends in every
  open tab. Nothing is sent for what was already there when orca opened.
- **Channel**: `notificationChannel` in `~/.orca/config.toml`, Claude Code's `preferredNotifChannel` values: `auto`
  (default), `iterm2` (OSC 9 `title: body`), `iterm2_with_bell` (OSC 9, then BEL), `kitty` (OSC 99 title, body and
  focus), `ghostty` (OSC 777 `notify;title;body`), `terminal_bell` (BEL) or `notifications_disabled`. `auto` picks
  `ghostty` in Rex (`REX_SESSION` or `TERM_PROGRAM=rex`), `iterm2` in iTerm2 (`TERM_PROGRAM=iTerm.app`,
  `LC_TERMINAL=iTerm2`) and WezTerm, `kitty` in kitty (`TERM=xterm-kitty`, `KITTY_WINDOW_ID`), `ghostty` in Ghostty,
  and BEL anywhere else (Claude Code sends nothing there).
- **Tab status** (OSC 7501, app `orca`, title `orca · <chat>`): `working` while any open chat runs a turn,
  `blocked` with kind `question` while questions wait (it wins over working), then `done` (the reply's gist) or `error`
  after the shown chat's last turn, `idle` before any; `state=clear` when orca quits. It is sent only when the
  terminal answered OpenTUI's `OSC 7501;?` query or orca runs in Rex, as Claude Code sends it only after that answer.
- **Progress** (OSC 9;4): indeterminate (`9;4;3`) while a turn runs, cleared (`9;4;0`) when none does and on quit; in
  Rex, Ghostty 1.2+, iTerm2 3.6.6+ and ConEmu, the terminals Claude Code sends it to, plus Rex.
- Inside tmux every sequence is wrapped for passthrough (`ESC P tmux; … ESC \`); tmux needs `set -g
  allow-passthrough on` to forward it.
- **On by default.** `/notifications off` (or `orca notifications off`) turns all of it off and clears the tab status;
  `/notifications on` turns it back on. It is saved as `notifications` in `config.toml`, and a running TUI picks a
  change up within a few seconds.

## Plugins

A plugin is a folder with `index.ts` (tools, prompt lines, skills, storage, hooks, bundles), optionally `ui.ts`
(tabs, counts, commands, tool lines, folds; drawn by orca) and `background.ts` (watchers, a memory section, a
runner, stop/remove hooks). Types: `src/core/plugins/types.ts`; the full guide is the `orca-plugin` skill
(`skills/orca-plugin/SKILL.md`, shipped in the binary). `src/test/plugins/example/` uses every slot (a test fixture,
not shipped).

- **Where**: orca ships no plugins. User plugins live in `~/.orca/plugins/`, outside this repository; a folder's
  own in `.orca/plugins/` (unless the folder is untrusted; a deprecated `.orca2/plugins/` is used when `.orca/plugins/`
  does not exist).
- **Imports**: a plugin imports `orca/plugin` (the types and helpers such as `definePlugin`, `writeAtomic`, `exec`,
  `z`) and, in its tests, `orca/plugin/testing`. The old `orca2/plugin` and `orca2/plugin/testing` still resolve
  to the same modules (deprecated aliases, so plugins written for orca2 keep loading); new plugins use `orca/plugin`. orca provides both when it loads a plugin, the installed binary
  included (`src/core/plugins/modules.ts`); for `bun test` and an editor, the plugins folder carries a `bunfig.toml`
  preloading `src/core/plugins/preload.ts` and a `tsconfig.json` mapping both paths to an orca checkout.
- **Enablement**: `plugins = [...]` in `~/.orca/config.toml` is the default for every bubble (without the line: none);
  each bubble then has its own on/off lists (Ctrl+P → `t`
  in the TUI, or `orca plugin enable|disable <name> --bubble`). The footer's `N plugins` and the agent's "Plugins on in
  this bubble" list are the same set. Read when an agent starts, so tools and prompt stay fixed for a run.
To enable several installed plugins together, run `orca plugin enable images sandbox tmux rex`. It asks once for the versions that need approval. Use `orca plugin show <name>` to inspect details.

- **Approval**: a user plugin loads only while its exact content (a hash of its files) is approved. `orca plugin
  enable` asks at a terminal, or accepts `--yes` in scripts and agents. Inside an agent it targets that conversation’s bubble, including from worker worktrees. Use `--global` to change the default, `inherit` to remove a bubble override, and `list --json` to verify the effective setting.
- **Settings**: `orca plugin config <name> [--set <key> <JSON> | --unset <key>]` reads effective settings or changes a documented plugin option. Bubble values override global ones.
- **Storage**: `$ORCA_DATA/<plugin>/` (conversation), `$ORCA_DATA/bubble/<plugin>/`, `$ORCA_DATA/global/<plugin>/`.
  `bubble/` links to the bubble's `data/` (made or moved when the conversation gets or joins a bubble) and `global/`
  to `~/.orca/global/`; both names are reserved, and a real folder under either is reported, never replaced.
- **Hooks**: `beforeTool` (run with changed input, block, or ask the user), `afterTool`, `beforeRequest`, `onInput`,
  and replacing a core tool (`replaces: true`).
- **Dev loop**: `orca plugin new <name> [--dir]`, `orca plugin check <name|folder>` (load, type-check against
  orca's types, run its tests in a temporary home), `orca plugin enable <name> [--from folder]` to install and turn on, `orca plugin update <name> [--from folder]` to re-approve a changed plugin without changing where it is on. New agents load the change at once; a running chat keeps its loaded plugins until `orca daemon stop` and reopening orca.

## Layout

```
src/config   paths (~/.orca), config.toml, state.sqlite, usage.jsonl
src/api      providers, accounts, OAuth
src/core     types, transcript, inbox, bubbles, archive, images, loop/, tools/, plugins/, runner/, daemon/,
             session (one run assembled), headless, trust, knowledge (reference sections)
src/tui      OpenTUI view, the app shell, the work page
src/cli      orca commands
src/test     shared test fixtures, plugins/example included
skills/      skills shipped with orca
```

Home: `config.toml`, `mcp.json`, `usage.jsonl`, `archive.sqlite`, `plugins/`, `skills/`, `global/<plugin>/`,
`bubbles/<id>/`, `conversations/<id>/{meta.json, transcript/, inbox/, runs/, logs/, daemon/, data/, images/}`,
`worktrees/<conversation>/<branch>`, `.runtime/` (sign-in, rate-limit state).

## Tests

`bun test` runs everything in a few seconds; `bunfig.toml` preloads a temporary `ORCA_HOME` for every test file.
`ORCA_SCRIPTED=<folder>` swaps the model for scripted replies (`<folder>/<agent>.json`) so tests can cross
processes (`src/core/e2e.test.ts`: daemon → worker process in a worktree → report → second turn), and
`ORCA_SELF` names the argv that runs orca itself.

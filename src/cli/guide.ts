import { COMMANDS, commandUsage, pluginCommands, type PluginCommand } from "../core/commands";
import { MCP_USAGE } from "./mcp";
import { PLUGIN_USAGE } from "./plugin";

const line = (usage: string, about: string): string => `${usage.padEnd(37)} ${about}`;
const CHAT_COMMANDS = COMMANDS.filter(c => c.run !== null).map(c => line(commandUsage(c), c.description)).join("\n  ");

export const BUBBLE_MERGE_USAGE = "orca bubble merge <from> <into> [--dry-run] [--force]";

export const USAGE = `orca [start] [folder]            open the TUI for a folder's conversation
  orca -p "task" [--json] [--model m] [--cwd folder] [--conversation id] [--bundle name] [--yes]
  orca msg "text" [--conversation id]  send input to a conversation's orchestrator
  orca list                            conversations
  orca spans [conversation] [--json]   where the wall-clock time went
  orca delete --conversation id        stop its agents and remove it
  orca bubbles                         bubbles and each one's home folder
  orca bubble <name|id> --dir <folder>  set a bubble's home folder (chats there see it first)
  ${BUBBLE_MERGE_USAGE}  merge memory, notebook, behavior, chats, plugins; keep <from> as a backup
  orca bubble remove <name|id>         remove a bubble no chat uses (e.g. a merge backup)
  orca daemon stop [--conversation id]  shut down the chat's orchestrator daemon (to load changed plugins use orca reload instead)
  ${CHAT_COMMANDS}
  orca mcp [test|login|logout] [name]
  ${PLUGIN_USAGE}
  orca clean [--preview] [--yes] [--json]  delete leftover storage after asking; --preview lists without deleting, --yes skips the question
  orca pull                            update ~/.orca/.runtime/app from origin/main and reinstall ~/.local/bin/orca
  orca skill                           print the guide for agents using this CLI
  orca version
  Each command above from model to untrust is also a slash command in the TUI (/model, ...) running the same code;
  without its argument the TUI offers a picker and the CLI lists the choices. --conversation defaults to
  $ORCA_CONVERSATION inside an agent, else the current folder's conversation.`;

const GUIDANCE = `How to use it as an agent:

- You run inside a conversation: $ORCA_CONVERSATION is its id, $ORCA_DATA its plugin data. Commands that take
  --conversation default to it, so model, effort, fast, compact, rename, reload, stop and daemon stop act on your own chat (the one the
  user is looking at). Pass --conversation id for another one.
- Scopes: plugin commands from an agent default to its conversation's bubble. Use --bubble <id> for another bubble and
  --global only when the user asks for a global change.
- --yes approves a plugin's exact content without asking. Use it only for an install or update the user requested;
  group the plugins of one request in one enable. Verify every change with orca plugin list --json (or show --json).
- After changing an installed plugin, run orca plugin update <name> [--from <folder>] --yes, never enable (enable also
  turns it on). New agents load the new version at once; a running chat keeps what it loaded until orca reload.
- Reloading plugins: after orca plugin update (or enable/disable), or when the user asks to refresh or reload plugins,
  run orca reload. It is allowed on your own conversation: the daemon finishes the current turn (yours), restarts with
  the installed plugins and the TUI follows by itself; the transcript, queued inbox, memory and running agents stay.
  It answers "reloading after this turn" or "reloaded: N plugins (changed: ...)".
- Read-only, safe any time: help, skill, version, list, bubbles, bubble merge --dry-run, spans, plugin list/show/check/help,
  plugin config without --set/--unset, mcp, mcp test, clean --preview, and model, effort, fast, accounts, mux or
  notifications without an argument (they list the choices, the current one marked *).
- Change state; only when the user asks: model/effort/fast/accounts/mux/notifications with an argument, compact, stop,
  clear-chat, msg, rename, bubble, bubble merge, trust/untrust, plugin enable/disable/inherit/update/new, plugin config
  --set/--unset, mcp login/logout. A running TUI shows a changed model, effort or account within a few seconds.
- Never without an explicit request, and never on your own conversation: delete, bubble remove, daemon stop, kill, clean (without --preview),
  pull, login, logout (orca reload is the exception above: use it, not daemon stop, to load plugins). They end agents, remove data, replace the binary or change sign-in.
- orca login gemini <name> saves a Google account label. Select it with
  orca accounts gemini:<name>. orca model lists its available models.
- orca login openrouter <name> signs in to OpenRouter in the browser and saves the key it issues. orca login
  openrouter|openai|anthropic <name> --key saves an API key typed on the terminal, so only the user runs it. Select
  either with orca accounts <provider>:<name>.
- Do not start the TUI (orca or orca start): it needs the user's terminal. orca -p runs a headless task and may
  spend model usage; use it only when asked.
- Writing a plugin: load the orca-plugin skill.`;

function tuiLines(plugins: PluginCommand[] | null): string {
  const only = COMMANDS.filter(c => c.run === null).map(c => `  /${c.name}: ${c.description}`);
  const added = plugins === null ? ["  (plugins' slash commands are listed when orca skill runs inside a conversation)"]
    : plugins.map(c => `  /${c.plugin} ${c.name} or /${c.name}: ${c.description} (CLI: orca ${c.plugin} ${c.name} [args] [--conversation id])`);
  return [...only, ...added].join("\n");
}

export async function agentGuide(conversation: string | null): Promise<string> {
  const plugins = conversation === null ? null : await pluginCommands(conversation);
  return `orca for agents

Commands (the same text as orca help, from this installed binary):
  ${USAGE}

orca mcp in detail:
  ${MCP_USAGE}

TUI-only slash commands (they only change what the user's screen shows; ask the user to type one if needed):
${tuiLines(plugins)}

${GUIDANCE}
`;
}

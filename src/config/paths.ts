import { homedir } from "node:os";
import { join } from "node:path";

const root = (): string => process.env.ORCA_HOME ?? join(homedir(), ".orca");
const conversation = (id: string): string => join(root(), "conversations", id);

export const paths = {
  get root(): string { return root(); },
  get config(): string { return join(root(), "config.toml"); },
  get runtime(): string { return join(root(), ".runtime"); },
  get memory(): string { return join(root(), ".runtime", "state.sqlite"); },
  get usage(): string { return join(root(), "usage.jsonl"); },
  get archive(): string { return join(root(), "archive.sqlite"); },
  get mcp(): string { return join(root(), "mcp.json"); },
  get plugins(): string { return join(root(), "plugins"); },
  get skills(): string { return join(root(), "skills"); },
  get globalData(): string { return join(root(), "global"); },
  get bubbles(): string { return join(root(), "bubbles"); },
  bubble: (id: string): string => join(root(), "bubbles", id),
  bubbleData: (id: string): string => join(root(), "bubbles", id, "data"),
  get conversations(): string { return join(root(), "conversations"); },
  conversation,
  meta: (id: string): string => join(conversation(id), "meta.json"),
  deleting: (id: string): string => join(conversation(id), "deleting"),
  transcript: (id: string, agent: string): string => join(conversation(id), "transcript", `${agent}.jsonl`),
  inbox: (id: string, agent: string): string => join(conversation(id), "inbox", agent),
  inboxes: (id: string): string => join(conversation(id), "inbox"),
  events: (id: string): string => join(conversation(id), "events"),
  runs: (id: string): string => join(conversation(id), "runs"),
  logs: (id: string): string => join(conversation(id), "logs"),
  daemon: (id: string): string => join(conversation(id), "daemon"),
  host: (id: string): string => join(conversation(id), "host"),
  spans: (id: string): string => join(conversation(id), "spans.jsonl"),
  images: (id: string): string => join(conversation(id), "images"),
  data: (id: string): string => join(conversation(id), "data"),
  worktree: (id: string, slug: string): string => join(root(), "worktrees", id, slug),
  worktrees: (id: string): string => join(root(), "worktrees", id),
};

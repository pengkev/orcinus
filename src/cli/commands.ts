import { fail, ok, type Result } from "../config";
import { rejectsArguments, type CoreCommand, type CommandContext } from "../core/commands";
import { listConversations, readConversation, type Conversation } from "../core/conversations";
import { ensureDaemon } from "../core/daemon/client";
import { stopAgents } from "../core/runner/runtime";

type Out = (text: string) => void;

export async function cliConversation(given: string | null, cwd: string): Promise<Result<Conversation>> {
  const id = given ?? process.env.ORCA_CONVERSATION ?? null;
  if (id !== null) {
    const found = await readConversation(id);
    return found === null ? fail(`no conversation ${id}`) : ok(found);
  }
  const here = (await listConversations()).find(c => c.directory === cwd);
  return here === undefined ? fail(`no conversation for ${cwd}; pass --conversation id (orca list shows them)`) : ok(here);
}

export function cliContext(given: string | null, cwd: string, out: Out): CommandContext {
  const ctx: CommandContext = {
    conversation: () => cliConversation(given, cwd),
    directory: cwd,
    ensureDaemon: conversation => ensureDaemon(conversation, null),
    stopAgents,
    write: text => { out(`${text}\n`); },
    openBrowser: async url => { Bun.spawn(process.platform === "darwin" ? ["open", url] : ["xdg-open", url], { stdout: "ignore", stderr: "ignore" }); },
    handOver: async argv => {
      if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) throw new Error("Gemini needs an interactive terminal; run this command from your terminal");
      const target = given ?? process.env.ORCA_CONVERSATION ?? null;
      const conversation = target === null ? null : await readConversation(target);
      if (target !== null && conversation === null) throw new Error(`no conversation ${target}`);
      return await Bun.spawn(argv, { cwd: conversation?.directory ?? cwd, stdin: "inherit", stdout: "inherit", stderr: "inherit", ...(ctx.signal === null ? {} : { signal: ctx.signal }) }).exited;
    },
    signal: null,
  };
  return ctx;
}

export function splitArgs(args: string[]): { positional: string[]; conversation: string | null } {
  const positional: string[] = [];
  let conversation: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? "";
    if (arg === "--conversation") { conversation = args[i + 1] ?? ""; i++; } else positional.push(arg);
  }
  return { positional, conversation };
}

export async function runCommand(c: CoreCommand, args: string[], out: Out, err: Out): Promise<number> {
  const run = c.run;
  if (run === null) { err(`orca: /${c.name} is TUI-only: ${c.description}\n`); return 2; }
  const { positional, conversation } = splitArgs(args);
  if (rejectsArguments(c, positional)) { err(`orca: ${c.name} takes no arguments\n`); return 2; }
  const ctx = cliContext(conversation === "" ? null : conversation, process.cwd(), out);
  if (positional.length === 0 && c.ask !== null) {
    if (c.ask.kind === "input") { err(`usage: orca ${c.name} ${c.args}\n`); return 2; }
    const listed = await c.ask.choices(ctx);
    if (!listed.ok) { err(`orca: ${listed.error}\n`); return 1; }
    out(`${listed.data.title.split("   ")[0] ?? c.name}; orca ${c.name} ${c.args} sets one:\n`);
    for (const choice of listed.data.choices) {
      const description = choice.detail === choice.value ? choice.label : choice.detail;
      out(`${choice.current ? "*" : " "} ${choice.value}${description.length > 0 && description !== choice.value ? `  ${description}` : ""}\n`);
    }
    return 0;
  }
  const googleAuth = (c.name === "login" || c.name === "logout") && positional[0] === "gemini"
    || c.name === "accounts" && positional[0]?.startsWith("gemini:") === true;
  const controller = new AbortController();
  const cancel = (): void => { controller.abort(); };
  if (googleAuth) {
    ctx.signal = controller.signal;
    process.once("SIGINT", cancel);
    process.once("SIGTERM", cancel);
  }
  const done = await run(positional, ctx).finally(() => {
    if (googleAuth) {
      process.off("SIGINT", cancel);
      process.off("SIGTERM", cancel);
    }
  });
  if (!done.ok) { err(`orca: ${done.error}\n`); return 1; }
  out(`${done.data}\n`);
  return 0;
}

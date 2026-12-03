import { enabledOf, hostRegistry, runPluginCommand } from "../core/host/remote";
import type { UiAsk } from "../core/host/protocol";

type Out = (text: string) => void;
type Ask = (question: string) => Promise<boolean>;

async function line(prompt: string): Promise<string | null> {
  process.stdout.write(prompt);
  for await (const text of console) return text;
  return null;
}

export async function runCliPluginCommand(conversation: string, plugin: string, args: string[], yes: boolean, out: Out, ask: Ask): Promise<number | null> {
  const registry = await hostRegistry(conversation);
  if (!registry.ok) return null;
  const found = enabledOf(registry.data).find(p => p.name === plugin);
  if (found === undefined) return null;
  const [name, ...rest] = args;
  const command = found.manifest.contributes.commands.find(c => c.name === name);
  if (command === undefined) {
    const known = found.manifest.contributes.commands.map(c => c.name);
    out(`${plugin} has ${known.length === 0 ? "no commands" : `the commands ${known.join(", ")}`}\nusage: orca ${plugin} <command> [args] [--conversation id] [--yes]\n`);
    return 2;
  }
  const tty = process.stdin.isTTY;
  const frontend = async (request: UiAsk): Promise<unknown> => {
    switch (request.kind) {
      case "note": out(`${request.text}\n`); return null;
      case "say": out(`${request.text}\n`); return null;
      case "open": out(`open ${request.path}\n`); return null;
      case "attach": out(request.attach.kind === "shown" ? `${request.attach.note}\n` : `attach with: ${request.attach.argv.join(" ")}\n`); return null;
      case "confirm": return yes ? true : tty ? ask(request.question) : false;
      case "input": return tty ? line(`${request.prompt} `) : null;
      case "pick": {
        if (!tty) return null;
        request.options.forEach((option, i) => { out(`  ${String(i + 1)}. ${option}\n`); });
        const picked = Number.parseInt((await line(`${request.title} [1-${String(request.options.length)}] `)) ?? "", 10);
        return Number.isInteger(picked) && picked >= 1 && picked <= request.options.length ? picked - 1 : null;
      }
    }
  };
  const ran = await runPluginCommand(conversation, plugin, command.name, rest.join(" "), frontend);
  if (!ran.ok) { process.stderr.write(`orca: ${plugin} ${command.name}: ${ran.error}\n`); return 1; }
  return 0;
}

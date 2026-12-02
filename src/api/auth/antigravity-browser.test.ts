import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loginAntigravityBrowser, logoutAntigravity } from "./antigravity-browser";

let dir: string;
beforeEach(async () => { dir = await mkdtemp(join(tmpdir(), "orca-browser-signin-")); });
afterEach(async () => { await rm(dir, { recursive: true, force: true }); });

async function setup(body: string) {
  await writeFile(join(dir, "agy"), `#!/usr/bin/env bun
import { join } from "node:path";
const file = name => join(import.meta.dir, name);
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
const init = { protocolVersion: 1, authMethods: [{ id: "oauth-personal", name: "Google" }] };
if (process.argv.slice(2).join(" ") !== "acp") process.exit(16);
for await (const line of console) {
  const r = JSON.parse(line);
  if (r.method === "initialize" && (r.params.protocolVersion !== 1 || Object.keys(r.params.clientCapabilities).length !== 0)) process.exit(17);
  if (r.method === "authenticate" && r.params.methodId !== "oauth-personal") process.exit(18);
  ${body}
}
`, { mode: 0o700 });
}

async function waitForAuth(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (await Bun.file(join(dir, "waiting")).exists()) return;
    await Bun.sleep(10);
  }
  throw new Error("test CLI did not receive browser sign-in request");
}

const waitForBrowser = `
if (r.method === "initialize") send(r.id, init);
else if (r.method === "authenticate") {
  await Bun.write(file("waiting"), String(process.pid));
  while (!await Bun.file(file("approved")).exists()) await Bun.sleep(10);
  send(r.id, {});
} else process.exit(19);`;

test("only Google's matching successful browser callback completes login", async () => {
  await setup(waitForBrowser);
  const controller = new AbortController();
  const result = loginAntigravityBrowser(controller.signal, dir);
  try {
    await waitForAuth();
    expect(await Promise.race([result.then(() => "premature"), Bun.sleep(30).then(() => "waiting")])).toBe("waiting");
    await Bun.write(join(dir, "approved"), "yes");
    expect(await result).toEqual({ ok: true, data: null });
  } finally { controller.abort(); await result; }
});

test("a rejected, missing, or unrelated receipt cannot sign in or reveal private diagnostics", async () => {
  for (const body of [
    'send(r.id, { protocolVersion: 1, authMethods: [] });',
    'send(r.id, { protocolVersion: 1, authMethods: [{ id: "oauth-personal", type: "terminal" }] });',
    'if (r.method === "initialize") send(r.id, init); else process.exit(0);',
    'if (r.method === "initialize") send(r.id, init); else send(99, {});',
    'if (r.method === "initialize") send(r.id, init); else send(r.id, { terms: "private-code" });',
    'if (r.method === "initialize") send(r.id, init); else console.log(JSON.stringify({ jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "private-code" } }));',
    'console.log("x".repeat(270000));',
  ]) {
    await setup(body);
    const result = await loginAntigravityBrowser(null, dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain("private-code");
  }
});

test("cancelling a browser sign-in ends its CLI and accepts no late approval", async () => {
  await setup(waitForBrowser);
  const controller = new AbortController();
  const result = loginAntigravityBrowser(controller.signal, dir);
  try {
    await waitForAuth();
    const pid = Number(await readFile(join(dir, "waiting"), "utf8"));
    controller.abort();
    expect(await result).toEqual({ ok: false, error: "Gemini sign-in was cancelled." });
    expect(() => process.kill(pid, 0)).toThrow();
    expect(await loginAntigravityBrowser(controller.signal, dir)).toEqual(await result);
  } finally { controller.abort(); await result; }
});

test("Gemini sign-out requires an advertised capability and its own empty acknowledgement", async () => {
  const consent = 'send(r.id, { protocolVersion: 1, agentCapabilities: { auth: { logout: {} } } });';
  const verify = 'if (r.method !== "logout" || Object.keys(r.params).length !== 0) process.exit(19);';
  await setup(`if (r.method === "initialize") { ${consent} } else { ${verify} send(r.id, {}); }`);
  expect(await logoutAntigravity(null, dir)).toEqual({ ok: true, data: null });
  for (const receipt of [
    'send(99, {});',
    'send(r.id, "private-token");',
    'console.log(JSON.stringify({jsonrpc:"2.0",id:r.id,error:{code:-32000,message:"private-token"}}));',
    'process.exit(0);',
  ]) {
    await setup(`if (r.method === "initialize") { ${consent} } else { ${verify} ${receipt} }`);
    const result = await logoutAntigravity(null, dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain("private-token");
  }
});

test("a CLI without the logout capability receives no logout request", async () => {
  await setup('if (r.method === "initialize") send(r.id, init); else { await Bun.write(file("unexpected"), r.method); send(r.id, {}); }');
  expect((await logoutAntigravity(null, dir)).ok).toBe(false);
  expect(await Bun.file(join(dir, "unexpected")).exists()).toBe(false);
});

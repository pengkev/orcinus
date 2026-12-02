import { openSync, closeSync, mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { z } from "zod";
import { BUILD_ID, errorMessage, fail, ok, parseJson, paths, type Result } from "../../config";
import { lockHeld, lockOwner, ownerAlive, pidAlive, tryStorageLock } from "../lock";
import { builtinPlugins, forgetPluginModules } from "../plugins/loader";
import { selfCommand } from "../runner/runtime";
import { HostMessage, type UiAsk } from "./protocol";
import { bindHost, HelloRecord, type PluginHost, type Serving } from "./server";
import { hostLock, socketFile, socketPathFile, startingLock } from "./where";

export type Frontend = (ask: UiAsk) => Promise<unknown>;
export type CallOptions = { frontend: Frontend | null; signal: AbortSignal | null };
const NO_OPTIONS: CallOptions = { frontend: null, signal: null };

export const HOST_START_MS = 10_000;

type Pending = { resolve: (result: Result<unknown>) => void; frontend: Frontend | null };

class Connection {
  private readonly socket: Socket;
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  closed = false;

  constructor(socket: Socket, private readonly onClose: () => void) {
    this.socket = socket;
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 1);
        if (line.length > 0) this.receive(line);
      }
    });
    const close = (): void => {
      if (this.closed) return;
      this.closed = true;
      for (const pending of this.pending.values()) pending.resolve(fail("plugin host stopped during the call (it crashed or reloaded); retry"));
      this.pending.clear();
      this.onClose();
    };
    socket.on("close", close);
    socket.on("error", close);
  }

  unref(): void { this.socket.unref(); }

  private write(message: unknown): void { if (!this.closed) this.socket.write(`${JSON.stringify(message)}\n`); }

  private receive(line: string): void {
    const raw = parseJson(line);
    const parsed = raw.ok ? HostMessage.safeParse(raw.data) : null;
    if (parsed === null || !parsed.success) return;
    const message = parsed.data;
    if (message.kind === "ui") {
      const frontend = this.pending.get(message.of)?.frontend ?? null;
      const answer = frontend === null ? Promise.resolve(null) : frontend(message.ask);
      void answer.then(data => { const json = z.json().safeParse(data ?? null); this.write({ kind: "ui-answer", id: message.id, data: json.success ? json.data : null }); },
        () => { this.write({ kind: "ui-answer", id: message.id, data: null }); });
      return;
    }
    const pending = this.pending.get(message.id);
    if (pending === undefined) return;
    this.pending.delete(message.id);
    pending.resolve(message.ok ? ok(message.data) : fail(message.error));
  }

  call(method: string, params: unknown, options: CallOptions): Promise<Result<unknown>> {
    if (this.closed) return Promise.resolve(fail("plugin host connection is closed"));
    const json = z.json().safeParse(params);
    if (!json.success) return Promise.resolve(fail(`${method}: the request is not JSON`));
    const id = this.next++;
    return new Promise(resolve => {
      const signal = options.signal;
      const abort = (): void => { this.write({ kind: "cancel", of: id }); };
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { resolve: result => { signal?.removeEventListener("abort", abort); resolve(result); }, frontend: options.frontend });
      this.write({ kind: "call", id, method, params: json.data });
    });
  }

  close(): void { this.socket.destroy(); }
}

type InProcess = { host: PluginHost; serving: Serving; socket: string; release: () => Promise<void> };

const inProcess = new Map<string, Promise<Result<InProcess>>>();
const connections = new Map<string, Promise<Result<Connection>>>();
const keyOf = (conversation: string): string => `${paths.root}\0${conversation}`;

export type HostMode = "inprocess" | "process";

export function hostMode(): HostMode {
  const forced = process.env.ORCA_HOST;
  if (forced === "inprocess" || forced === "process") return forced;
  if (builtinPlugins().length > 0) return "inprocess";
  const self = process.env.ORCA_SELF;
  const script = process.argv[1] ?? "";
  return (self === undefined || self.length === 0) && /\.test\.[jt]sx?$/.test(script) ? "inprocess" : "process";
}

async function readSocket(conversation: string): Promise<string> {
  const written = await Bun.file(socketPathFile(conversation)).text().catch(() => "");
  return written.trim().length > 0 ? written.trim() : socketFile(conversation);
}

function open(path: string, key: string): Promise<Result<Connection>> {
  return new Promise(resolve => {
    const socket = connect(path);
    const failed = (error: unknown): void => { socket.destroy(); resolve(fail(errorMessage(error))); };
    socket.once("error", failed);
    socket.once("connect", () => {
      socket.off("error", failed);
      resolve(ok(new Connection(socket, () => { connections.delete(key); })));
    });
  });
}

async function hostAlive(conversation: string): Promise<boolean> {
  const owner = await lockOwner(hostLock(conversation));
  return owner !== null && ownerAlive(owner);
}

async function hostReady(conversation: string): Promise<string | null> {
  if (!await hostAlive(conversation) || !await Bun.file(socketPathFile(conversation)).exists()) return null;
  const path = await readSocket(conversation);
  const probe = await open(path, `probe\0${conversation}`);
  if (!probe.ok) return null;
  probe.data.close();
  return path;
}

function startInProcess(conversation: string): Promise<Result<InProcess>> {
  const key = keyOf(conversation);
  const existing = inProcess.get(key);
  if (existing !== undefined) return existing;
  const started = (async (): Promise<Result<InProcess>> => {
    let reloading: Promise<void> | null = null;
    const bound = await bindHost(conversation, text => { process.stderr.write(text); }, (_serving, host) => ({
      stop: () => { void stopInProcess(conversation); },
      reload: async () => { reloading ??= (async () => { await host.dispose(); await forgetPluginModules(); await host.load(); reloading = null; })(); await reloading; },
    }));
    if (!bound.ok) return bound;
    bound.data.serving.server.unref();
    return ok(bound.data);
  })();
  inProcess.set(key, started);
  void started.then(result => { if (!result.ok) inProcess.delete(key); });
  return started;
}

async function stopInProcess(conversation: string): Promise<void> {
  const key = keyOf(conversation);
  const running = inProcess.get(key);
  if (running === undefined) return;
  inProcess.delete(key);
  const started = await running;
  if (!started.ok) return;
  await started.data.host.dispose();
  await started.data.serving.close();
  await started.data.release();
}

function spawnHost(conversation: string): Result<{ exited: () => boolean }> {
  try {
    mkdirSync(paths.logs(conversation), { recursive: true, mode: 0o700 });
    const fd = openSync(join(paths.logs(conversation), "host.log"), "a");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !["ORCA_AGENT", "ORCA_DATA", "ORCA_ARTIFACTS"].includes(key)) env[key] = value;
    const proc = Bun.spawn([...selfCommand(), "host", "--conversation", conversation], { cwd: paths.root, env, stdin: "ignore", stdout: fd, stderr: fd, detached: true });
    proc.unref();
    closeSync(fd);
    return ok({ exited: () => proc.exitCode !== null || proc.signalCode !== null });
  } catch (error) { return fail(errorMessage(error)); }
}

export async function ensureHost(conversation: string): Promise<Result<string>> {
  if (hostMode() === "inprocess") {
    const started = await startInProcess(conversation);
    return started.ok ? ok(started.data.socket) : started;
  }
  const ready = await hostReady(conversation);
  if (ready !== null) return ok(ready);
  await mkdir(paths.host(conversation), { recursive: true, mode: 0o700 });
  const release = await tryStorageLock(startingLock(conversation), conversation);
  if (release === null) return joinHostStart(conversation);
  try {
    const late = await hostReady(conversation);
    if (late !== null) return ok(late);
    const spawned = spawnHost(conversation);
    if (!spawned.ok) return fail(`plugin host unavailable: ${spawned.error}`);
    const deadline = Date.now() + HOST_START_MS;
    while (Date.now() < deadline) {
      const path = await hostReady(conversation);
      if (path !== null) return ok(path);
      if (spawned.data.exited() && !await hostAlive(conversation)) break;
      await Bun.sleep(50);
    }
    return fail(`plugin host unavailable: it did not start; see ${join(paths.logs(conversation), "host.log")}`);
  } finally { await release(); }
}

async function joinHostStart(conversation: string): Promise<Result<string>> {
  const deadline = Date.now() + HOST_START_MS + 2000;
  while (Date.now() < deadline) {
    const path = await hostReady(conversation);
    if (path !== null) return ok(path);
    if (!await lockHeld(startingLock(conversation))) {
      const late = await hostReady(conversation);
      return late !== null ? ok(late) : fail(`plugin host unavailable: another start of it ended without a host; see ${join(paths.logs(conversation), "host.log")}`);
    }
    await Bun.sleep(50);
  }
  return fail("plugin host unavailable: another process is still starting it");
}

async function connection(conversation: string): Promise<Result<Connection>> {
  const key = keyOf(conversation);
  const existing = connections.get(key);
  if (existing !== undefined) {
    const found = await existing;
    if (found.ok && !found.data.closed) return found;
    connections.delete(key);
  }
  const opening = (async (): Promise<Result<Connection>> => {
    const where = await ensureHost(conversation);
    if (!where.ok) return where;
    const opened = await open(where.data, key);
    if (!opened.ok) return fail(`plugin host unavailable: ${opened.error}`);
    if (hostMode() === "inprocess") opened.data.unref();
    const hello = await opened.data.call("hello", { build: BUILD_ID, pid: process.pid }, NO_OPTIONS);
    const parsed = hello.ok ? HelloRecord.safeParse(hello.data) : null;
    if (parsed === null || !parsed.success) { opened.data.close(); return fail(`plugin host unavailable: ${hello.ok ? "it did not say hello" : hello.error}`); }
    if (parsed.data.build !== BUILD_ID) {
      await opened.data.call("stop", {}, NO_OPTIONS);
      opened.data.close();
      return fail(`plugin host was from orca ${parsed.data.build}; it was stopped, retry`);
    }
    return opened;
  })();
  connections.set(key, opening);
  const result = await opening;
  if (!result.ok) connections.delete(key);
  return result;
}

export async function hostCall<T>(conversation: string, method: string, params: unknown, schema: z.ZodType<T>, options: CallOptions = NO_OPTIONS): Promise<Result<T>> {
  let conn = await connection(conversation);
  if (!conn.ok) conn = await connection(conversation);
  if (!conn.ok) return conn;
  const answer = await conn.data.call(method, params, options);
  if (!answer.ok) return answer;
  const parsed = schema.safeParse(answer.data);
  return parsed.success ? ok(parsed.data) : fail(`plugin host answered ${method} with an unexpected shape: ${parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ")}`);
}

export async function hostPid(conversation: string): Promise<number | null> {
  const owner = await lockOwner(hostLock(conversation));
  return owner !== null && pidAlive(owner.pid) ? owner.pid : null;
}

export function forgetConnection(conversation: string): void {
  const key = keyOf(conversation);
  const existing = connections.get(key);
  connections.delete(key);
  void existing?.then(c => { if (c.ok) c.data.close(); });
}

export async function stopHost(conversation: string): Promise<void> {
  if (inProcess.has(keyOf(conversation))) { forgetConnection(conversation); await stopInProcess(conversation); return; }
  const pid = await hostPid(conversation);
  if (pid === null) return;
  const key = keyOf(conversation);
  const existing = connections.get(key);
  const conn = existing === undefined ? await open(await readSocket(conversation), key) : await existing;
  if (conn.ok) { await conn.data.call("stop", {}, NO_OPTIONS); conn.data.close(); }
  connections.delete(key);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && pidAlive(pid)) await Bun.sleep(50);
  if (pidAlive(pid)) { try { process.kill(pid, "SIGTERM"); } catch { return; } }
}

const Before = z.object({ before: z.record(z.string(), z.string()) });

export async function reloadHost(conversation: string): Promise<Result<{ before: Record<string, string>; after: Record<string, string> }>> {
  const pid = await hostPid(conversation);
  const running = inProcess.has(keyOf(conversation)) || pid !== null;
  const reloaded = running ? await hostCall(conversation, "reload", {}, Before) : ok({ before: {} });
  if (!reloaded.ok) return reloaded;
  if (hostMode() === "process") {
    forgetConnection(conversation);
    const deadline = Date.now() + 5000;
    while (pid !== null && Date.now() < deadline && pidAlive(pid)) await Bun.sleep(50);
  }
  const hello = await hostCall(conversation, "hello", { build: BUILD_ID, pid: process.pid }, HelloRecord);
  if (!hello.ok) return hello;
  return ok({ before: reloaded.data.before, after: hello.data.plugins });
}

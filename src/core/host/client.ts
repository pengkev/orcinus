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
import { bindHost, HelloRecord, STARTED, type PluginHost, type Serving } from "./server";
import { hostLock, socketFile, socketPathFile, startingLock } from "./where";

export type Frontend = (ask: UiAsk) => Promise<unknown>;
export type CallOptions = { frontend: Frontend | null; signal: AbortSignal | null; repeat: boolean };
const NO_OPTIONS: CallOptions = { frontend: null, signal: null, repeat: false };

export const HOST_LIMITS = { startMs: 120_000, retryMs: 3000, quickMs: 45_000, slowMs: 120_000, stopMs: 2000, cancelMs: 3000, pulseMs: 5000, misses: 6 };

const QUICK = ["hello", "registry", "hook", "status", "tab.rows", "tab.details", "memory", "runners", "reload", "stop"];
const SLOW = ["drain", "lifecycle", "emit"];
const REPEATABLE = ["hello", "registry", "status", "tab.rows", "tab.details", "memory", "runners"];
const STOPPED = "plugin host stopped during the call (it crashed or reloaded); retry";

const limitOf = (method: string): number | null => QUICK.includes(method) ? HOST_LIMITS.quickMs : SLOW.includes(method) ? HOST_LIMITS.slowMs : null;
const seconds = (ms: number): string => `${String(Math.round(ms / 100) / 10)} s`;

export function outdated(host: { build: string; started: number }, client: { build: string; started: number }): boolean {
  return host.build !== client.build && host.started < client.started;
}

type Pending = { resolve: (result: Result<unknown>) => void; frontend: Frontend | null };

class Connection {
  private readonly socket: Socket;
  private next = 1;
  private readonly pending = new Map<number, Pending>();
  private pulse: ReturnType<typeof setInterval> | null = null;
  private heard = true;
  private missed = 0;
  private ending = STOPPED;
  closed = false;

  constructor(socket: Socket, private readonly onClose: () => void, private readonly onStall: (() => void) | null) {
    this.socket = socket;
    socket.setEncoding("utf8");
    let buffer = "";
    socket.on("data", (chunk: string) => {
      this.heard = true;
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
      this.rest();
      for (const pending of [...this.pending.values()]) pending.resolve(fail(this.ending));
      this.pending.clear();
      this.onClose();
    };
    socket.on("close", close);
    socket.on("error", close);
  }

  unref(): void { this.socket.unref(); }

  private write(message: unknown): void { if (!this.closed) this.socket.write(`${JSON.stringify(message)}\n`); }

  private rest(): void {
    if (this.pulse !== null) clearInterval(this.pulse);
    this.pulse = null;
  }

  private watch(): void {
    const stall = this.onStall;
    if (this.pulse !== null || stall === null) return;
    this.heard = true;
    this.missed = 0;
    this.pulse = setInterval(() => {
      this.missed = this.heard ? 0 : this.missed + 1;
      this.heard = false;
      if (this.missed < HOST_LIMITS.misses) { this.write({ kind: "call", id: 0, method: "ping", params: {} }); return; }
      this.ending = `plugin host did not answer for ${seconds(HOST_LIMITS.misses * HOST_LIMITS.pulseMs)}; it was stopped, retry`;
      stall();
      this.socket.destroy();
    }, HOST_LIMITS.pulseMs);
  }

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
    this.pending.get(message.id)?.resolve(message.ok ? ok(message.data) : fail(message.error));
  }

  call(method: string, params: unknown, options: CallOptions, limitMs: number | null): Promise<Result<unknown>> {
    if (this.closed) return Promise.resolve(fail(STOPPED));
    const json = z.json().safeParse(params);
    if (!json.success) return Promise.resolve(fail(`${method}: the request is not JSON`));
    const id = this.next++;
    return new Promise(resolve => {
      const signal = options.signal;
      const timers: ReturnType<typeof setTimeout>[] = [];
      const abort = (): void => {
        this.write({ kind: "cancel", of: id });
        timers.push(setTimeout(() => { settle(fail(`${method} was cancelled; the plugin host did not confirm it within ${seconds(HOST_LIMITS.cancelMs)}`)); }, HOST_LIMITS.cancelMs));
      };
      const settle = (result: Result<unknown>): void => {
        if (!this.pending.delete(id)) return;
        for (const timer of timers) clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (this.pending.size === 0) this.rest();
        resolve(result);
      };
      if (limitMs !== null) timers.push(setTimeout(() => { this.write({ kind: "cancel", of: id }); settle(fail(`plugin host did not answer ${method} within ${seconds(limitMs)}`)); }, limitMs));
      signal?.addEventListener("abort", abort, { once: true });
      this.pending.set(id, { resolve: settle, frontend: options.frontend });
      this.write({ kind: "call", id, method, params: json.data });
      if (signal !== null && signal.aborted) abort();
      this.watch();
    });
  }

  close(): void { this.socket.destroy(); }
}

type InProcess = { host: PluginHost; serving: Serving; socket: string; release: () => Promise<void> };

const HOST_TAKEN = 70;
const failures = new Map<string, { at: number; error: string }>();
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

function open(path: string, key: string, onStall: (() => void) | null): Promise<Result<Connection>> {
  return new Promise(resolve => {
    const socket = connect(path);
    const failed = (error: unknown): void => { socket.destroy(); resolve(fail(errorMessage(error))); };
    socket.once("error", failed);
    socket.once("connect", () => {
      socket.off("error", failed);
      resolve(ok(new Connection(socket, () => { connections.delete(key); }, onStall)));
    });
  });
}

export async function hostPid(conversation: string): Promise<number | null> {
  const owner = await lockOwner(hostLock(conversation));
  return owner !== null && ownerAlive(owner) ? owner.pid : null;
}

const hostAlive = async (conversation: string): Promise<boolean> => await hostPid(conversation) !== null;

function signalHost(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  if (pid === process.pid) return;
  try { process.kill(pid, signal); } catch {}
}

async function gone(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline && pidAlive(pid)) await Bun.sleep(50);
  return !pidAlive(pid);
}

async function killHost(conversation: string): Promise<void> {
  const pid = await hostPid(conversation);
  if (pid !== null) signalHost(pid, "SIGKILL");
}

async function hostReady(conversation: string): Promise<string | null> {
  if (!await hostAlive(conversation) || !await Bun.file(socketPathFile(conversation)).exists()) return null;
  const path = await readSocket(conversation);
  const probe = await open(path, `probe\0${conversation}`, null);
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

function spawnHost(conversation: string): Result<{ exited: () => boolean; refused: () => boolean }> {
  try {
    mkdirSync(paths.logs(conversation), { recursive: true, mode: 0o700 });
    const fd = openSync(join(paths.logs(conversation), "host.log"), "a");
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) if (value !== undefined && !["ORCA_AGENT", "ORCA_DATA", "ORCA_ARTIFACTS"].includes(key)) env[key] = value;
    const proc = Bun.spawn([...selfCommand(), "host", "--conversation", conversation], { cwd: paths.root, env, stdin: "ignore", stdout: fd, stderr: fd, detached: true });
    proc.unref();
    closeSync(fd);
    return ok({ exited: () => proc.exitCode !== null || proc.signalCode !== null, refused: () => proc.exitCode === HOST_TAKEN });
  } catch (error) { return fail(errorMessage(error)); }
}

export async function ensureHost(conversation: string): Promise<Result<string>> {
  if (hostMode() === "inprocess") {
    const started = await startInProcess(conversation);
    return started.ok ? ok(started.data.socket) : started;
  }
  const ready = await hostReady(conversation);
  if (ready !== null) return ok(ready);
  const key = keyOf(conversation);
  const recent = failures.get(key);
  if (recent !== undefined && Date.now() - recent.at < HOST_LIMITS.retryMs) return fail(recent.error);
  if (!await Bun.file(paths.meta(conversation)).exists()) return fail(`plugin host unavailable: no conversation ${conversation}`);
  await mkdir(paths.host(conversation), { recursive: true, mode: 0o700 });
  const release = await tryStorageLock(startingLock(conversation), conversation);
  if (release === null) return joinHostStart(conversation);
  let started: Result<string>;
  try { started = await startHost(conversation); } finally { await release(); }
  if (started.ok) failures.delete(key); else failures.set(key, { at: Date.now(), error: started.error });
  return started;
}

async function startHost(conversation: string): Promise<Result<string>> {
  const log = join(paths.logs(conversation), "host.log");
  const deadline = Date.now() + HOST_LIMITS.startMs;
  for (let attempt = 0; attempt < 3; attempt++) {
    const late = await hostReady(conversation);
    if (late !== null) return ok(late);
    const spawned = spawnHost(conversation);
    if (!spawned.ok) return fail(`plugin host unavailable: ${spawned.error}`);
    for (;;) {
      const path = await hostReady(conversation);
      if (path !== null) return ok(path);
      if (spawned.data.exited() && !await hostAlive(conversation)) break;
      if (Date.now() >= deadline) {
        await killHost(conversation);
        return fail(`plugin host unavailable: it did not serve within ${seconds(HOST_LIMITS.startMs)} and was stopped; see ${log}`);
      }
      await Bun.sleep(50);
    }
    if (!spawned.data.refused()) break;
  }
  return fail(`plugin host unavailable: it did not start; see ${log}`);
}

async function joinHostStart(conversation: string): Promise<Result<string>> {
  const deadline = Date.now() + HOST_LIMITS.startMs + 2000;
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
    const inside = hostMode() === "inprocess";
    const opened = await open(where.data, key, inside ? null : () => { void killHost(conversation); });
    if (!opened.ok) return fail(`plugin host unavailable: ${opened.error}`);
    if (inside) opened.data.unref();
    const hello = await opened.data.call("hello", { build: BUILD_ID, pid: process.pid }, NO_OPTIONS, HOST_LIMITS.quickMs);
    const parsed = hello.ok ? HelloRecord.safeParse(hello.data) : null;
    if (parsed === null || !parsed.success) { opened.data.close(); return fail(`plugin host unavailable: ${hello.ok ? "it did not say hello" : hello.error}`); }
    if (outdated(parsed.data, { build: BUILD_ID, started: STARTED })) {
      await opened.data.call("stop", {}, NO_OPTIONS, HOST_LIMITS.stopMs);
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

async function callOnce(conversation: string, method: string, params: unknown, options: CallOptions): Promise<Result<unknown>> {
  let conn = await connection(conversation);
  if (!conn.ok) conn = await connection(conversation);
  if (!conn.ok) return conn;
  return conn.data.call(method, params, options, limitOf(method));
}

export async function hostCall<T>(conversation: string, method: string, params: unknown, schema: z.ZodType<T>, options: CallOptions = NO_OPTIONS): Promise<Result<T>> {
  const repeats = options.repeat || REPEATABLE.includes(method) ? 2 : 0;
  let answer = await callOnce(conversation, method, params, options);
  for (let again = 0; again < repeats && !answer.ok && answer.error === STOPPED; again++) answer = await callOnce(conversation, method, params, options);
  if (!answer.ok) return answer;
  const parsed = schema.safeParse(answer.data);
  return parsed.success ? ok(parsed.data) : fail(`plugin host answered ${method} with an unexpected shape: ${parsed.error.issues.map(i => `${i.path.join(".")} ${i.message}`).join("; ")}`);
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
  const conn = existing === undefined ? await open(await readSocket(conversation), key, null) : await existing;
  if (conn.ok) { await conn.data.call("stop", {}, NO_OPTIONS, HOST_LIMITS.stopMs); conn.data.close(); }
  connections.delete(key);
  if (await gone(pid, 5000)) return;
  signalHost(pid, "SIGTERM");
  if (await gone(pid, 2000)) return;
  signalHost(pid, "SIGKILL");
  await gone(pid, 2000);
}

const Before = z.object({ before: z.record(z.string(), z.string()) });

export async function reloadHost(conversation: string): Promise<Result<{ before: Record<string, string>; after: Record<string, string> }>> {
  const pid = await hostPid(conversation);
  const running = inProcess.has(keyOf(conversation)) || pid !== null;
  const asked = running ? await hostCall(conversation, "reload", {}, Before) : ok({ before: {} });
  if (!asked.ok && hostMode() === "inprocess") return asked;
  if (hostMode() === "process") {
    forgetConnection(conversation);
    if (!asked.ok) await stopHost(conversation);
    else if (pid !== null) await gone(pid, 5000);
  }
  const hello = await hostCall(conversation, "hello", { build: BUILD_ID, pid: process.pid }, HelloRecord);
  if (!hello.ok) return hello;
  return ok({ before: asked.ok ? asked.data.before : {}, after: hello.data.plugins });
}

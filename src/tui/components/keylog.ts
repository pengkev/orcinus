import { appendFileSync } from "node:fs";

export const KEYLOG_ENV = "ORCA_KEYLOG";

export function keyLogPath(env: Record<string, string | undefined> = process.env): string | null {
  const path = env[KEYLOG_ENV];
  return path !== undefined && path.length > 0 ? path : null;
}

let redacted = false;

export function redactKeyLog(on: boolean): void { redacted = on; }

export const keyLogRedacted = (): boolean => redacted;

export function keyLog(line: string, path: string | null = keyLogPath()): void {
  if (path === null) return;
  try { appendFileSync(path, `${new Date().toISOString()} ${line}\n`, { mode: 0o600 }); } catch { return; }
}

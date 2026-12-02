import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { paths } from "../../config";

const SOCKET_BYTES = 100;

export const hostLock = (conversation: string): string => join(paths.host(conversation), "lock");
export const startingLock = (conversation: string): string => join(paths.host(conversation), "starting");
export const socketPathFile = (conversation: string): string => join(paths.host(conversation), "sock.path");
export const viewsFile = (conversation: string): string => join(paths.host(conversation), "views.jsonl");

export function socketFile(conversation: string): string {
  const preferred = join(paths.host(conversation), "sock");
  if (Buffer.byteLength(preferred) <= SOCKET_BYTES) return preferred;
  return join(tmpdir(), `orca-${createHash("sha256").update(preferred).digest("hex").slice(0, 16)}.sock`);
}

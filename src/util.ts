import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";

export const APP_NAME = "ani-conn";

export const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  blue: "\x1b[34m",
  cyan: "\x1b[36m",
};

export function runtimeDir(): string {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  // Keep the path short so Unix domain sockets stay under the ~104 byte limit.
  const base = fs.existsSync("/tmp") ? "/tmp" : os.tmpdir();
  const dir = path.join(base, `${APP_NAME}-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}
  return dir;
}

export function stateDir(): string {
  const base = process.env.XDG_STATE_HOME || path.join(os.homedir(), ".local", "state");
  const dir = path.join(base, APP_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function formatParts(parts: unknown[]): string {
  return parts
    .map((part) => {
      if (typeof part === "string") return part;
      try {
        return JSON.stringify(part);
      } catch {
        return String(part);
      }
    })
    .join(" ");
}

export function debugLog(...parts: unknown[]): void {
  if (!process.env.ANI_CONN_DEBUG) return;
  try {
    fs.appendFileSync(
      path.join(stateDir(), "debug.log"),
      `[${new Date().toISOString()}] ${formatParts(parts)}\n`,
    );
  } catch {}
}

export function errorLog(...parts: unknown[]): void {
  try {
    fs.appendFileSync(
      path.join(stateDir(), "error.log"),
      `[${new Date().toISOString()}] ${formatParts(parts)}\n`,
    );
  } catch {}
}

export function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString("hex");
}

export function extractTitle(args: string[]): string | undefined {
  for (const arg of args) {
    if (arg.startsWith("--force-media-title=")) {
      return arg.slice("--force-media-title=".length);
    }
  }
  return undefined;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

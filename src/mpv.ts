import fs from "node:fs";
import net from "node:net";
import { debugLog, errorLog, randomToken, runtimeDir } from "./util";

export interface MpvProps {
  timePos?: number;
  pause?: boolean;
  speed?: number;
  duration?: number;
  seeking?: boolean;
  pausedForCache?: boolean;
}

export interface StartOptions {
  args: string[];
  extraArgs?: string[];
  mpvBin?: string;
  onProps?: (props: MpvProps) => void;
  onExit?: (code: number | null) => void;
}

interface PendingCommand {
  resolve: (value: any) => void;
  reject: (err: Error) => void;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MpvPlayer {
  props: MpvProps = {};
  readonly socketPath: string;
  readonly exited: Promise<void>;

  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private sock: net.Socket | null = null;
  private buffer = "";
  private nextRequestId = 1;
  private pending = new Map<number, PendingCommand>();
  private exitedFlag = false;
  private exitResolve: (() => void) | null = null;
  private onProps?: (props: MpvProps) => void;
  private onExit?: (code: number | null) => void;

  constructor() {
    this.socketPath = `${runtimeDir()}/m-${randomToken(6)}.sock`;
    this.exited = new Promise((resolve) => {
      this.exitResolve = resolve;
    });
  }

  get alive(): boolean {
    return this.proc !== null && !this.exitedFlag;
  }

  async start(opts: StartOptions): Promise<void> {
    const mpvBin = opts.mpvBin || process.env.ANI_CONN_MPV || "mpv";
    this.onProps = opts.onProps;
    this.onExit = opts.onExit;

    try {
      fs.unlinkSync(this.socketPath);
    } catch {}

    const args = opts.args.filter((arg) => !arg.startsWith("--input-ipc-server"));
    const cmd = [
      mpvBin,
      `--input-ipc-server=${this.socketPath}`,
      ...(opts.extraArgs ?? []),
      ...args,
    ];
    debugLog("mpv spawn", cmd);

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(cmd, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        env: process.env,
      });
    } catch (err) {
      this.exitedFlag = true;
      this.exitResolve?.();
      throw err;
    }
    this.proc = proc;

    void proc.exited
      .then((code) => this.handleExit(code))
      .catch((err) => {
        errorLog("mpv exit handler failed", String(err));
        this.handleExit(null);
      });

    try {
      await this.connect();
    } catch (err) {
      await this.stop().catch(() => {});
      throw err;
    }

    this.observe("time-pos", 1);
    this.observe("pause", 2);
    this.observe("speed", 3);
    this.observe("duration", 4);
    this.observe("seeking", 5);
    this.observe("paused-for-cache", 6);
  }

  private observe(name: string, id: number): void {
    this.command(["observe_property", id, name]).catch(() => {});
  }

  private connect(): Promise<void> {
    const deadline = Date.now() + 8000;
    return new Promise((resolve, reject) => {
      const attempt = () => {
        if (this.exitedFlag) {
          reject(new Error("mpv exited before its IPC socket was ready"));
          return;
        }
        const sock = net.createConnection(this.socketPath);
        let settled = false;

        sock.once("connect", () => {
          settled = true;
          this.sock = sock;
          this.attachSocket(sock);
          resolve();
        });

        sock.once("error", (err) => {
          if (settled) return;
          sock.destroy();
          if (Date.now() >= deadline) {
            reject(new Error(`Timed out waiting for mpv IPC socket (${err.message})`));
          } else {
            setTimeout(attempt, 80);
          }
        });
      };
      attempt();
    });
  }

  private attachSocket(sock: net.Socket): void {
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string | Buffer) => {
      this.buffer += chunk.toString();
      let newline: number;
      while ((newline = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, newline).trim();
        this.buffer = this.buffer.slice(newline + 1);
        if (!line) continue;
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        this.handleMessage(message);
      }
    });
    sock.on("error", () => {});
    sock.on("close", () => {
      if (this.sock === sock) this.sock = null;
    });
  }

  private handleMessage(message: any): void {
    if (typeof message?.request_id === "number" && this.pending.has(message.request_id)) {
      const pending = this.pending.get(message.request_id)!;
      this.pending.delete(message.request_id);
      if (message.error === "success") pending.resolve(message.data ?? null);
      else pending.reject(new Error(String(message.error ?? "mpv command failed")));
      return;
    }

    if (message?.event !== "property-change" || typeof message.name !== "string") return;

    const value = message.data;
    let changed = false;
    const set = <K extends keyof MpvProps>(key: K, next: MpvProps[K]) => {
      if (this.props[key] !== next) {
        this.props[key] = next;
        changed = true;
      }
    };

    switch (message.name) {
      case "time-pos":
        set("timePos", typeof value === "number" ? value : undefined);
        break;
      case "pause":
        set("pause", typeof value === "boolean" ? value : undefined);
        break;
      case "speed":
        set("speed", typeof value === "number" ? value : undefined);
        break;
      case "duration":
        set("duration", typeof value === "number" ? value : undefined);
        break;
      case "seeking":
        set("seeking", typeof value === "boolean" ? value : undefined);
        break;
      case "paused-for-cache":
        set("pausedForCache", typeof value === "boolean" ? value : undefined);
        break;
    }

    if (changed) {
      try {
        this.onProps?.({ ...this.props });
      } catch (err) {
        errorLog("mpv onProps callback failed", String(err));
      }
    }
  }

  command(command: unknown[], timeoutMs = 3000): Promise<any> {
    const sock = this.sock;
    if (!sock || sock.destroyed || this.exitedFlag) {
      return Promise.reject(new Error("mpv is not connected"));
    }
    const request_id = this.nextRequestId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(request_id);
        reject(new Error(`mpv IPC timeout for ${JSON.stringify(command)}`));
      }, timeoutMs);

      this.pending.set(request_id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });

      try {
        sock.write(JSON.stringify({ command, request_id }) + "\n");
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(request_id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  setProperty(name: string, value: unknown): Promise<any> {
    return this.command(["set_property", name, value]);
  }

  getProperty(name: string): Promise<any> {
    return this.command(["get_property", name]);
  }

  private handleExit(code: number | null): void {
    if (this.exitedFlag) return;
    this.exitedFlag = true;
    debugLog("mpv exited", this.socketPath, code);
    try {
      this.sock?.destroy();
    } catch {}
    this.sock = null;
    for (const pending of this.pending.values()) {
      pending.reject(new Error("mpv exited"));
    }
    this.pending.clear();
    try {
      fs.unlinkSync(this.socketPath);
    } catch {}
    this.exitResolve?.();
    try {
      this.onExit?.(code);
    } catch (err) {
      errorLog("mpv onExit callback failed", String(err));
    }
  }

  async stop(): Promise<void> {
    const proc = this.proc;
    if (!proc) {
      await this.exited;
      return;
    }
    if (!this.exitedFlag) {
      try {
        this.sock?.write(JSON.stringify({ command: ["quit"] }) + "\n");
      } catch {}
      try {
        proc.kill("SIGTERM");
      } catch {}
      await Promise.race([this.exited, delay(1000)]);
      if (!this.exitedFlag) {
        try {
          proc.kill("SIGKILL");
        } catch {}
        await Promise.race([this.exited, delay(500)]);
      }
    }
    try {
      this.sock?.destroy();
    } catch {}
    this.sock = null;
    try {
      fs.unlinkSync(this.socketPath);
    } catch {}
  }
}

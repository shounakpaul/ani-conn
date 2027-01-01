import fs from "node:fs";
import path from "node:path";
import type { ServerWebSocket } from "bun";
import { MpvPlayer } from "./mpv";
import { claimCodeAndAnnounce } from "./rendezvous";
import { openTunnel, type TunnelHandle } from "./tunnel";
import type { ClientMessage, ServerMessage, SyncState } from "./types";
import {
  c,
  debugLog,
  errorLog,
  errorMessage,
  extractTitle,
  randomToken,
  runtimeDir,
  shellQuote,
} from "./util";

interface WsData {
  id: number;
}

const SYNC_INTERVAL_MS = 250;

export async function runHost(aniCliArgs: string[] = []): Promise<number> {
  const aniCliPath = Bun.which("ani-cli");
  if (!aniCliPath) {
    console.error(
      `${c.red}ani-cli not found in PATH.${c.reset} Install it first: https://github.com/pystardust/ani-cli`,
    );
    return 1;
  }

  const mpvBin = process.env.ANI_CONN_MPV || Bun.which("mpv") || "";
  if (!mpvBin) {
    console.error(
      `${c.red}mpv not found in PATH.${c.reset} Install mpv or set ANI_CONN_MPV to its path.`,
    );
    return 1;
  }

  const localToken = randomToken(24);
  let sessionCode = "";
  let publicUrl = "";
  let hostPlayer: MpvPlayer | null = null;
  let currentPlay: { args: string[]; title?: string } | null = null;
  let lastState: SyncState | null = null;
  const clients = new Set<ServerWebSocket<WsData>>();
  let nextClientId = 0;
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  let closed = false;
  let playChain: Promise<void> = Promise.resolve();
  let tunnel: TunnelHandle | null = null;
  let launcherPath: string | null = null;

  function send(ws: ServerWebSocket<WsData>, message: ServerMessage): void {
    try {
      ws.send(JSON.stringify(message));
    } catch {
      clients.delete(ws);
    }
  }

  function broadcast(message: ServerMessage): void {
    const data = JSON.stringify(message);
    for (const ws of [...clients]) {
      try {
        ws.send(data);
      } catch {
        clients.delete(ws);
      }
    }
  }

  function buildState(): SyncState | null {
    const player = hostPlayer;
    if (!player || !player.alive) return null;
    const timePos = player.props.timePos;
    if (typeof timePos !== "number" || !Number.isFinite(timePos)) return null;
    return {
      timePos,
      pause: player.props.pause === true,
      speed:
        typeof player.props.speed === "number" && player.props.speed > 0
          ? player.props.speed
          : 1,
      duration:
        typeof player.props.duration === "number" ? player.props.duration : undefined,
      buffering: player.props.pausedForCache === true,
    };
  }

  function broadcastState(): void {
    if (closed) return;
    const state = buildState();
    if (!state) return;
    lastState = state;
    broadcast({ type: "state", ...state });
  }

  async function replaceHostPlayback(args: string[]): Promise<void> {
    if (closed) return;

    const oldPlayer = hostPlayer;
    hostPlayer = null;
    currentPlay = null;
    lastState = null;
    if (oldPlayer) await oldPlayer.stop();

    if (closed) return;

    const player = new MpvPlayer();
    let announcedPause: boolean | undefined;
    let announcedBuffering: boolean | undefined;

    const startPromise = player.start({
      args,
      mpvBin,
      onProps(props) {
        if (hostPlayer !== player || closed) return;
        const pause = props.pause === true;
        const buffering = props.pausedForCache === true;
        if (pause !== announcedPause || buffering !== announcedBuffering) {
          announcedPause = pause;
          announcedBuffering = buffering;
          broadcastState();
        }
      },
      onExit(code) {
        debugLog("host mpv exited", code);
        if (hostPlayer !== player) return;
        hostPlayer = null;
        currentPlay = null;
        lastState = null;
        broadcast({ type: "stop" });
      },
    });

    hostPlayer = player;
    currentPlay = { args, title: extractTitle(args) };
    broadcast({ type: "play", args, title: currentPlay.title });

    try {
      await startPromise;
      if (hostPlayer === player && !closed) broadcastState();
    } catch (err) {
      errorLog("failed to start host mpv", errorMessage(err));
      if (hostPlayer === player) {
        hostPlayer = null;
        currentPlay = null;
        lastState = null;
        broadcast({ type: "stop" });
      }
    }
  }

  function enqueuePlay(args: string[]): Promise<void> {
    playChain = playChain
      .then(() => replaceHostPlayback(args))
      .catch((err) => {
        errorLog("play queue failed", errorMessage(err));
      });
    return playChain;
  }

  async function cleanup(): Promise<void> {
    if (closed) return;
    closed = true;

    if (syncTimer) {
      clearInterval(syncTimer);
      syncTimer = null;
    }

    const closeMsg = JSON.stringify({ type: "session-closed" } satisfies ServerMessage);
    const hadClients = clients.size > 0;
    for (const ws of [...clients]) {
      try {
        ws.send(closeMsg);
        ws.close(1000, "session closed");
      } catch {}
    }
    clients.clear();
    // Give queued WebSocket messages a moment to flush before the tunnel
    // and local server are torn down.
    if (hadClients) await new Promise((resolve) => setTimeout(resolve, 150));

    const player = hostPlayer;
    hostPlayer = null;
    currentPlay = null;
    lastState = null;
    if (player) {
      try {
        await player.stop();
      } catch {}
    }

    try {
      server.stop(true);
    } catch {}
    if (tunnel) {
      try {
        await tunnel.close();
      } catch {}
    }
    if (launcherPath) {
      try {
        fs.unlinkSync(launcherPath);
      } catch {}
      launcherPath = null;
    }
  }

  const server = Bun.serve<WsData>({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req, srv) {
      const url = new URL(req.url);

      if (url.pathname === "/ws") {
        if (url.searchParams.get("code") !== sessionCode) {
          return new Response("Invalid session code", { status: 403 });
        }
        const data: WsData = { id: ++nextClientId };
        const upgraded = srv.upgrade(req, { data });
        if (upgraded) return undefined as unknown as Response;
        return new Response("WebSocket upgrade failed", { status: 400 });
      }

      if (url.pathname === "/local/play") {
        if (req.method !== "POST") {
          return new Response("Method Not Allowed", { status: 405 });
        }
        if (req.headers.get("x-ani-conn-token") !== localToken) {
          return new Response("Forbidden", { status: 403 });
        }
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return new Response("Bad JSON", { status: 400 });
        }
        const rawArgs = (body as { args?: unknown } | null)?.args;
        if (!Array.isArray(rawArgs) || rawArgs.length === 0) {
          return new Response("Missing args", { status: 400 });
        }
        const args = rawArgs.map((arg) => String(arg));
        debugLog("local play request", args);
        await enqueuePlay(args);
        return Response.json({ ok: true });
      }

      if (url.pathname === "/health") {
        return new Response("ok");
      }

      return new Response("ani-conn session server", { status: 404 });
    },
    websocket: {
      open(ws) {
        clients.add(ws);
        send(ws, { type: "hello", code: sessionCode, playing: currentPlay !== null });
        if (currentPlay) {
          send(ws, { type: "play", args: currentPlay.args, title: currentPlay.title });
          const state = buildState() ?? lastState;
          if (state) send(ws, { type: "state", ...state });
        }
        debugLog("client joined", ws.data.id, "total", clients.size);
      },
      message(ws, message) {
        let parsed: ClientMessage | null = null;
        try {
          parsed = JSON.parse(String(message)) as ClientMessage;
        } catch {}
        if (parsed?.type === "ping") send(ws, { type: "pong" });
      },
      close(ws) {
        clients.delete(ws);
        debugLog("client left", ws.data.id, "total", clients.size);
      },
    },
  });

  if (server.port == null) {
    console.error(`${c.red}Failed to start local session server.${c.reset}`);
    await cleanup();
    return 1;
  }

  syncTimer = setInterval(() => {
    if (hostPlayer && hostPlayer.alive) broadcastState();
  }, SYNC_INTERVAL_MS);

  try {
    console.log(`${c.dim}Opening OpenTunnel...${c.reset}`);
    tunnel = await openTunnel(server.port);
    publicUrl = tunnel.url;

    const { code } = await claimCodeAndAnnounce(publicUrl);
    sessionCode = code;
  } catch (err) {
    console.error(`\n${c.red}Failed to create session:${c.reset} ${errorMessage(err)}`);
    await cleanup();
    return 1;
  }

  console.log(`\n${c.green}${c.bold}Session created!${c.reset}`);
  console.log(`  ${c.bold}Code:${c.reset} ${c.cyan}${c.bold}${sessionCode}${c.reset}`);
  console.log(`  ${c.dim}URL:  ${publicUrl}${c.reset}`);
  console.log(`\n${c.dim}Friends can join by running ${c.reset}ani-conn${c.dim} → Join session.${c.reset}`);
  console.log(`${c.dim}Starting ani-cli... your mpv controls playback for everyone.${c.reset}\n`);

  // Make a tiny executable launcher for ANI_CLI_PLAYER so ani-cli can invoke
  // our TypeScript wrapper without relying on the file's executable bit.
  // The filename must contain "mpv" because ani-cli picks its mpv argument
  // handling branch with a `*mpv*` case match on ANI_CLI_PLAYER.
  launcherPath = path.join(runtimeDir(), `mpv-ani-conn-${randomToken(4)}.sh`);
  const playerScript = path.join(import.meta.dir, "player.ts");
  fs.writeFileSync(
    launcherPath,
    `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(playerScript)} "$@"\n`,
    { mode: 0o755 },
  );
  try {
    fs.chmodSync(launcherPath, 0o755);
  } catch {}

  const child = Bun.spawn([aniCliPath, ...aniCliArgs], {
    stdio: ["inherit", "inherit", "inherit"],
    env: {
      ...process.env,
      ANI_CLI_PLAYER: launcherPath,
      ANI_CONN_LOCAL_URL: `http://127.0.0.1:${server.port}`,
      ANI_CONN_LOCAL_TOKEN: localToken,
    },
  });

  let childExited = false;
  const onSignal = () => {
    if (!childExited) {
      try {
        child.kill("SIGTERM");
      } catch {}
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  const exitCode = await child.exited;
  childExited = true;
  process.off("SIGINT", onSignal);
  process.off("SIGTERM", onSignal);

  await cleanup();
  return exitCode ?? 0;
}

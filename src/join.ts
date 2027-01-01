import { createInterface } from "node:readline/promises";
import { MpvPlayer } from "./mpv";
import { lookupSession, normalizeCode } from "./rendezvous";
import type { ClientMessage, ServerMessage, SyncState } from "./types";
import {
  c,
  debugLog,
  errorLog,
  errorMessage,
  extractTitle,
} from "./util";

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeWsUrl(baseUrl: string, code: string): string {
  const url = new URL(baseUrl);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/ws";
  url.search = "";
  url.searchParams.set("code", code);
  return url.toString();
}

async function promptCode(raw?: string): Promise<string | null> {
  if (raw !== undefined) {
    const code = normalizeCode(raw);
    if (!code) {
      console.error(`${c.red}Invalid code:${c.reset} a session code is exactly 5 digits.`);
      return null;
    }
    return code;
  }

  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    while (true) {
      const answer = await rl.question("Enter 5-digit session code: ");
      const code = normalizeCode(answer);
      if (code) return code;
      console.log(`${c.yellow}Please enter exactly 5 digits.${c.reset}`);
    }
  } catch {
    return null;
  } finally {
    rl.close();
  }
}

export async function runJoin(rawCode?: string): Promise<number> {
  const code = await promptCode(rawCode);
  if (!code) return 1;
  const sessionCode = code;

  console.log(`${c.dim}Looking up session ${sessionCode}...${c.reset}`);
  let sessionUrl: string;
  try {
    const session = await lookupSession(sessionCode);
    if (!session) {
      console.error(
        `${c.red}No active session found for code ${c.reset}${c.bold}${sessionCode}${c.reset}${c.red}.${c.reset}\n` +
          `${c.dim}The code may be wrong, or the host may have ended the session.${c.reset}`,
      );
      return 1;
    }
    sessionUrl = session.url;
  } catch (err) {
    console.error(
      `${c.red}Could not look up session:${c.reset} ${errorMessage(err)}`,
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

  let stopped = false;
  let sessionClosed = false;
  let ws: WebSocket | null = null;
  let everOpened = false;
  let player: MpvPlayer | null = null;
  let currentKey: string | null = null;
  let pendingState: (SyncState & { receivedAt: number }) | null = null;
  let applying = false;
  let suppressSeekUntil = 0;
  let printedWaiting = false;
  let switching = false;
  let playGeneration = 0;
  let opChain: Promise<void> = Promise.resolve();
  let stopResolve!: () => void;
  const stopPromise = new Promise<void>((resolve) => {
    stopResolve = resolve;
  });

  function enqueueOp(op: () => Promise<void>): void {
    opChain = opChain.then(op).catch((err) => {
      errorLog("client op failed", errorMessage(err));
    });
  }

  function stopNow(): void {
    if (stopped) return;
    stopped = true;
    stopResolve();
    try {
      ws?.close();
    } catch {}
  }

  async function stopPlayer(clearState = true): Promise<void> {
    const old = player;
    player = null;
    currentKey = null;
    if (clearState) pendingState = null;
    if (old) {
      try {
        await old.stop();
      } catch {}
    }
  }

  async function seekPlayer(p: MpvPlayer, target: number): Promise<void> {
    const clamped = Math.max(0, target);
    suppressSeekUntil = performance.now() + 1200;
    debugLog("client seek", clamped);
    try {
      await p.setProperty("time-pos", clamped);
    } catch (err) {
      debugLog("client seek failed", errorMessage(err));
    }
  }

  async function applyState(p: MpvPlayer, state: SyncState & { receivedAt: number }): Promise<void> {
    if (player !== p || !p.alive) return;
    const current = p.props.timePos;
    if (typeof current !== "number" || !Number.isFinite(current)) return;

    const now = performance.now();
    const speed = state.speed > 0 ? state.speed : 1;
    const effectivePause = state.pause || state.buffering === true;
    const target =
      state.timePos + (effectivePause ? 0 : ((now - state.receivedAt) / 1000) * speed);
    const drift = current - target;
    const seeking = p.props.seeking === true || now < suppressSeekUntil;

    if (effectivePause) {
      if (p.props.pause !== true) {
        p.props.pause = true;
        try {
          await p.setProperty("pause", true);
        } catch {}
      }
      if (!seeking && Math.abs(drift) > 0.7) {
        await seekPlayer(p, target);
      }
    } else if (p.props.pause === true) {
      if (!seeking && Math.abs(drift) > 0.5) {
        await seekPlayer(p, target);
      }
      p.props.pause = false;
      try {
        await p.setProperty("pause", false);
      } catch {}
    } else if (!seeking && Math.abs(drift) > 0.9) {
      await seekPlayer(p, target);
    }
  }

  async function applyLoop(): Promise<void> {
    if (applying) return;
    applying = true;
    try {
      while (!stopped && player && player.alive && pendingState) {
        const p = player;
        if (typeof p.props.timePos !== "number" || !Number.isFinite(p.props.timePos)) break;
        const state = pendingState;
        pendingState = null;
        await applyState(p, state);
      }
    } finally {
      applying = false;
    }
  }

  async function handlePlay(args: string[], title: string | undefined, gen: number): Promise<void> {
    const key = JSON.stringify(args);
    if (key === currentKey && player && player.alive) {
      if (gen === playGeneration) {
        switching = false;
        void applyLoop();
      }
      return;
    }

    await stopPlayer(false);
    if (stopped || sessionClosed) return;

    const clientArgs = args.filter(
      (arg) => arg !== "--pause" && !arg.startsWith("--pause="),
    );
    const p = new MpvPlayer();
    currentKey = key;
    player = p;
    const label = title || extractTitle(args) || "anime";
    console.log(`\n${c.green}▶ Playing:${c.reset} ${label}`);

    try {
      await p.start({
        args: clientArgs,
        extraArgs: ["--pause=yes"],
        mpvBin,
        onProps() {
          if (player === p && !switching && !applying) void applyLoop();
        },
        onExit(code) {
          debugLog("client mpv exited", code);
          if (player !== p) return;
          player = null;
          currentKey = null;
          pendingState = null;
          if (!stopped && !sessionClosed) {
            console.log(
              `\n${c.yellow}mpv closed.${c.reset} Waiting for host to start another episode...`,
            );
            printedWaiting = true;
          }
        },
      });
    } catch (err) {
      errorLog("failed to start client mpv", errorMessage(err));
      if (player === p) {
        player = null;
        currentKey = null;
      }
      if (!stopped && !sessionClosed) {
        console.error(`${c.red}Failed to start mpv:${c.reset} ${errorMessage(err)}`);
      }
    }

    if (gen === playGeneration) {
      switching = false;
      if (!stopped && player === p) void applyLoop();
    }
  }

  function handleMessage(raw: string): void {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(raw) as ServerMessage;
    } catch {
      return;
    }

    switch (msg.type) {
      case "hello": {
        if (!everOpened) everOpened = true;
        if (!msg.playing && !printedWaiting) {
          console.log(`${c.dim}Waiting for host to start an anime...${c.reset}`);
          printedWaiting = true;
        }
        if (msg.playing) printedWaiting = false;
        break;
      }
      case "play": {
        playGeneration++;
        const gen = playGeneration;
        switching = true;
        pendingState = null;
        printedWaiting = false;
        enqueueOp(() => handlePlay(msg.args, msg.title, gen));
        break;
      }
      case "state": {
        pendingState = { ...msg, receivedAt: performance.now() };
        if (!switching) void applyLoop();
        break;
      }
      case "stop": {
        playGeneration++;
        const gen = playGeneration;
        switching = true;
        pendingState = null;
        enqueueOp(async () => {
          await stopPlayer();
          if (gen === playGeneration) switching = false;
          if (!stopped && !sessionClosed) {
            console.log(`\n${c.dim}Playback stopped. Waiting for host...${c.reset}`);
            printedWaiting = true;
          }
        });
        break;
      }
      case "session-closed": {
        sessionClosed = true;
        console.log(`\n${c.yellow}Host ended the session.${c.reset}`);
        stopNow();
        break;
      }
      case "pong":
        break;
    }
  }

  function connectOnce(): Promise<boolean> {
    return new Promise((resolve) => {
      let opened = false;
      let settled = false;
      let pingTimer: ReturnType<typeof setInterval> | null = null;
      const done = () => {
        if (settled) return;
        settled = true;
        if (pingTimer) clearInterval(pingTimer);
        resolve(opened);
      };

      let sock: WebSocket;
      try {
        sock = new WebSocket(makeWsUrl(sessionUrl, sessionCode));
      } catch (err) {
        errorLog("could not create WebSocket", errorMessage(err));
        done();
        return;
      }
      ws = sock;

      pingTimer = setInterval(() => {
        try {
          if (sock.readyState === WebSocket.OPEN) {
            sock.send(JSON.stringify({ type: "ping" } satisfies ClientMessage));
          }
        } catch {}
      }, 20_000);

      sock.addEventListener("open", () => {
        opened = true;
        everOpened = true;
        debugLog("ws open");
      });
      sock.addEventListener("message", (event) => {
        if (typeof event.data === "string") handleMessage(event.data);
      });
      sock.addEventListener("error", () => {
        debugLog("ws error");
      });
      sock.addEventListener("close", (event) => {
        debugLog("ws close", event.code, event.reason);
        done();
      });
    });
  }

  console.log(`${c.dim}Connecting to host...${c.reset}`);

  let failStreak = 0;
  let hadConnected = false;
  while (!stopped && !sessionClosed) {
    const opened = await Promise.race([connectOnce(), stopPromise.then(() => false)]);
    if (stopped || sessionClosed) break;

    if (opened) {
      hadConnected = true;
      failStreak = 0;
    } else {
      failStreak++;
    }

    const maxFailures = hadConnected ? 15 : 5;
    if (failStreak >= maxFailures) {
      console.error(
        `\n${c.red}Could not connect to session ${sessionCode}.${c.reset} The host may have ended the session or the tunnel may be unavailable.`,
      );
      break;
    }

    if (failStreak === 1) {
      console.log(
        hadConnected
          ? `${c.yellow}Connection lost. Reconnecting...${c.reset}`
          : `${c.yellow}Could not reach the host yet. Retrying...${c.reset}`,
      );
    }

    const waitMs = Math.min(4000, 400 * 2 ** Math.min(failStreak - 1, 4));
    await Promise.race([delay(waitMs), stopPromise]);
  }

  await stopPlayer();
  if (stopped && !sessionClosed) {
    console.log(`\n${c.dim}Left session ${sessionCode}.${c.reset}`);
  }
  return 0;
}


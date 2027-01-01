#!/usr/bin/env bun
/**
 * MPV launcher wrapper used as ANI_CLI_PLAYER.
 *
 * ani-cli calls this with the same arguments it would pass to mpv. The
 * wrapper forwards the arguments to the local ani-conn controller, which
 * spawns mpv with an IPC socket and broadcasts the playback to the session.
 */
import { debugLog, errorLog } from "./util";

const args = process.argv.slice(2);
const localUrl = process.env.ANI_CONN_LOCAL_URL;
const token = process.env.ANI_CONN_LOCAL_TOKEN;

async function forwardToController(): Promise<boolean> {
  if (!localUrl || !token) return false;
  try {
    const res = await fetch(`${localUrl.replace(/\/+$/, "")}/local/play`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-ani-conn-token": token,
      },
      body: JSON.stringify({ args }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) {
      errorLog("controller rejected play request", res.status, await res.text().catch(() => ""));
      return false;
    }
    debugLog("forwarded playback to controller", args);
    return true;
  } catch (err) {
    errorLog("could not reach ani-conn controller", String(err));
    return false;
  }
}

if (!(await forwardToController())) {
  // Fallback so the host can still watch if the controller is unavailable.
  const mpvBin = process.env.ANI_CONN_MPV || "mpv";
  try {
    Bun.spawn([mpvBin, ...args], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref();
  } catch (err) {
    errorLog("fallback mpv spawn failed", String(err));
    process.exitCode = 1;
  }
}

import { randomInt } from "node:crypto";
import { debugLog, errorMessage } from "./util";

/**
 * Tiny rendezvous layer that maps a 5-digit session code to the host's
 * random OpenTunnel URL. It uses a public ntfy.sh topic per code by default.
 * Set ANI_CONN_NTFY_URL to point at a self-hosted ntfy server.
 */
const TOPIC_PREFIX = "ani-conn-v1-";

function ntfyBase(): string {
  return (process.env.ANI_CONN_NTFY_URL || "https://ntfy.sh").replace(/\/+$/, "");
}

export function normalizeCode(input: string): string | null {
  const trimmed = input.trim();
  return /^\d{5}$/.test(trimmed) ? trimmed : null;
}

interface TopicMessage {
  event?: string;
  id?: string;
  time?: number;
  expires?: number;
  message?: string;
}

export interface SessionRecord {
  url: string;
  createdAt: number;
  expires?: number;
  messageId?: string;
}

function parseNdjson(text: string): TopicMessage[] {
  const out: TopicMessage[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") out.push(parsed as TopicMessage);
    } catch {}
  }
  return out;
}

async function pollTopic(code: string): Promise<{ sessions: SessionRecord[]; activeRaw: number }> {
  const base = ntfyBase();
  const res = await fetch(`${base}/${TOPIC_PREFIX}${code}/json?poll=1&since=all`, {
    headers: { accept: "application/x-ndjson" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Rendezvous service returned HTTP ${res.status}`);
  }
  const messages = parseNdjson(await res.text());
  const nowSeconds = Date.now() / 1000;
  const sessions: SessionRecord[] = [];
  let activeRaw = 0;

  for (const msg of messages) {
    if (msg.event !== "message") continue;
    const expired = typeof msg.expires === "number" && msg.expires > 0 && msg.expires <= nowSeconds;
    if (!expired) activeRaw++;
    if (expired || typeof msg.message !== "string") continue;

    let body: unknown;
    try {
      body = JSON.parse(msg.message);
    } catch {
      continue;
    }
    if (!body || typeof body !== "object") continue;
    const record = body as { v?: unknown; url?: unknown; createdAt?: unknown };
    if (record.v !== 1 || typeof record.url !== "string") continue;
    if (!/^https?:\/\//.test(record.url)) continue;

    sessions.push({
      url: record.url,
      createdAt:
        typeof record.createdAt === "number" ? record.createdAt : (msg.time ?? 0) * 1000,
      expires: msg.expires,
      messageId: msg.id,
    });
  }

  return { sessions, activeRaw };
}

export async function lookupSession(code: string): Promise<SessionRecord | null> {
  const { sessions } = await pollTopic(code);
  if (sessions.length === 0) return null;
  sessions.sort((a, b) => b.createdAt - a.createdAt);
  return sessions[0]!;
}

async function publish(code: string, url: string): Promise<string | undefined> {
  const base = ntfyBase();
  const body = JSON.stringify({ v: 1, url, createdAt: Date.now() });
  const res = await fetch(`${base}/${TOPIC_PREFIX}${code}`, {
    method: "POST",
    headers: {
      "content-type": "text/plain",
      title: "ani-conn session",
      cache: "yes",
      firebase: "no",
    },
    body,
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) {
    throw new Error(`Rendezvous service returned HTTP ${res.status}`);
  }
  try {
    const json = (await res.json()) as { id?: string };
    return json.id;
  } catch {
    return undefined;
  }
}

export async function claimCodeAndAnnounce(url: string): Promise<{ code: string; messageId?: string }> {
  for (let attempt = 0; attempt < 30; attempt++) {
    const code = String(randomInt(0, 100000)).padStart(5, "0");
    let topic: { sessions: SessionRecord[]; activeRaw: number };
    try {
      topic = await pollTopic(code);
    } catch (err) {
      throw new Error(`Could not reach rendezvous service: ${errorMessage(err)}`);
    }
    if (topic.activeRaw > 0 || topic.sessions.length > 0) {
      debugLog("code already in use, retrying", code);
      continue;
    }
    const messageId = await publish(code, url);
    debugLog("announced session", code, messageId);
    return { code, messageId };
  }
  throw new Error("Could not find a free 5-digit session code. Please try again.");
}

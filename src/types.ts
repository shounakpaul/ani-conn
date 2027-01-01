export interface SyncState {
  timePos: number;
  pause: boolean;
  speed: number;
  duration?: number;
  buffering?: boolean;
}

export type ServerMessage =
  | { type: "hello"; code: string; playing: boolean }
  | { type: "play"; args: string[]; title?: string }
  | ({ type: "state" } & SyncState)
  | { type: "stop" }
  | { type: "session-closed"; reason?: string }
  | { type: "pong" };

export type ClientMessage = { type: "ping" } | { type: "pong" };

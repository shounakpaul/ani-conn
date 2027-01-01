import { randomBytes } from "node:crypto";
import { create } from "@opentunnel/client";
import { debugLog } from "./util";

export interface TunnelHandle {
  url: string;
  route: string;
  close(): Promise<void>;
}

export async function openTunnel(port: number): Promise<TunnelHandle> {
  const client = create();
  // Route names are the only secret in the public URL, so keep them random.
  const route = `ac${randomBytes(7).toString("hex")}`;
  const profile = process.env.ANI_CONN_OPENTUNNEL_PROFILE || "ani-conn";

  let connection;
  try {
    connection = await client.tunnel.connect({
      profile,
      routes: { [route]: `127.0.0.1:${port}` },
      onEvent(event) {
        debugLog("tunnel event", event);
      },
    });
  } catch (err) {
    await client.dispose().catch(() => {});
    throw err;
  }

  const url = connection.urls[route];
  if (!url) {
    await connection.close().catch(() => {});
    await client.dispose().catch(() => {});
    throw new Error("OpenTunnel did not return a public URL");
  }

  let closed = false;
  return {
    url,
    route,
    async close() {
      if (closed) return;
      closed = true;
      try {
        await connection.close();
      } catch {}
      try {
        await client.dispose();
      } catch {}
    },
  };
}

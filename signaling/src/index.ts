import { createRoomBody, roomCodeSchema, wsQuery } from "./protocol";
import { newRoomCode } from "./random";

export { Room } from "./room";

const MAX_BODY_BYTES = 1024;
const CODE_ATTEMPTS = 5;
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const json = (body: unknown, status: number): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...CORS } });

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);

    if (url.pathname === "/rooms") {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return createRoom(req, env);
    }

    const ws = /^\/rooms\/([^/]+)\/ws$/.exec(url.pathname);
    if (ws && req.method === "GET") {
      const code = roomCodeSchema.safeParse(ws[1]);
      const query = wsQuery.safeParse({ gameId: url.searchParams.get("gameId") });
      if (!code.success || !query.success) return json({ error: "bad room code or gameId" }, 400);
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "expected a WebSocket upgrade" }, 426);
      return env.ROOM.getByName(`${query.data.gameId}:${code.data}`).fetch(req);
    }

    return json({ error: "not found" }, 404);
  },
} satisfies ExportedHandler<Env>;

async function createRoom(req: Request, env: Env): Promise<Response> {
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return json({ error: "body too large" }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return json({ error: "invalid JSON" }, 400);
  }
  const body = createRoomBody.safeParse(raw);
  if (!body.success) return json({ error: body.error.issues[0]?.message ?? "invalid body" }, 400);

  for (let i = 0; i < CODE_ATTEMPTS; i++) {
    const code = newRoomCode();
    const reserved = await env.ROOM.getByName(`${body.data.gameId}:${code}`).reserve(body.data);
    if (reserved.ok) return json({ code }, 201);
  }
  return json({ error: "could not allocate a room code" }, 503);
}

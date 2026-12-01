import { z } from "zod";
import { PARTY_GAME_ID } from "./party-protocol";
import { createRoomBody, roomCodeSchema, wsQuery } from "./protocol";
import { newRoomCode } from "./random";

export { Party } from "./party";
// Old protocol v1 (WebRTC signaling). Kept until released game versions no longer use it.
export { Room } from "./room";

const createPartyBody = z.strictObject({ version: z.string().min(1).max(64) });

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

    if (url.pathname === "/parties") {
      if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
      if (req.method !== "POST") return json({ error: "method not allowed" }, 405);
      return createParty(req, env);
    }

    const party = /^\/parties\/([^/]+)\/ws$/.exec(url.pathname);
    if (party && req.method === "GET") {
      const code = roomCodeSchema.safeParse(party[1]);
      if (!code.success) return json({ error: "bad party code" }, 400);
      if (req.headers.get("Upgrade") !== "websocket") return json({ error: "expected a WebSocket upgrade" }, 426);
      return env.PARTY.getByName(`${PARTY_GAME_ID}:${code.data}`).fetch(req);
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

async function readJson(req: Request): Promise<{ ok: true; data: unknown } | { ok: false; res: Response }> {
  const text = await req.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BODY_BYTES) return { ok: false, res: json({ error: "body too large" }, 413) };
  try {
    return { ok: true, data: JSON.parse(text) };
  } catch {
    return { ok: false, res: json({ error: "invalid JSON" }, 400) };
  }
}

async function createParty(req: Request, env: Env): Promise<Response> {
  const raw = await readJson(req);
  if (!raw.ok) return raw.res;
  const body = createPartyBody.safeParse(raw.data);
  if (!body.success) return json({ error: body.error.issues[0]?.message ?? "invalid body" }, 400);
  for (let i = 0; i < CODE_ATTEMPTS; i++) {
    const code = newRoomCode();
    const reserved = await env.PARTY.getByName(`${PARTY_GAME_ID}:${code}`).reserve(body.data);
    if (reserved.ok) return json({ code }, 201);
  }
  return json({ error: "could not allocate a party code" }, 503);
}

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

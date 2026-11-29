import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/protocol";

const GAME = "test-game";
const VERSION = "1.0.0";

/** A WebSocket client with an awaitable message queue. */
class Client {
  private queue: ServerMessage[] = [];
  private waiters: ((m: ServerMessage) => void)[] = [];
  closed: { code: number } | null = null;

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data as string) as ServerMessage;
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code };
    });
  }

  next(timeoutMs = 2000): Promise<ServerMessage> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for a message")), timeoutMs);
      this.waiters.push((m) => {
        clearTimeout(timer);
        resolve(m);
      });
    });
  }

  async expectNothing(ms = 100): Promise<void> {
    await new Promise((r) => setTimeout(r, ms));
    expect(this.queue).toEqual([]);
  }

  send(msg: unknown): void {
    this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  hello(role: "host" | "guest", extra: Record<string, unknown> = {}): void {
    this.send({ t: "hello", protocol: 1, gameId: GAME, version: VERSION, role, ...extra });
  }
}

async function createRoom(body: Record<string, unknown> = {}): Promise<string> {
  const res = await exports.default.fetch(
    new Request("http://signal.test/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameId: GAME, version: VERSION, ...body }),
    }),
  );
  expect(res.status).toBe(201);
  const { code } = (await res.json()) as { code: string };
  return code;
}

async function connect(code: string, gameId = GAME): Promise<Client> {
  const res = await exports.default.fetch(
    new Request(`http://signal.test/rooms/${code}/ws?gameId=${gameId}`, { headers: { Upgrade: "websocket" } }),
  );
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket on upgrade response");
  ws.accept();
  return new Client(ws);
}

async function welcomed(c: Client): Promise<Extract<ServerMessage, { t: "welcome" }>> {
  const m = await c.next();
  if (m.t !== "welcome") throw new Error(`expected welcome, got ${JSON.stringify(m)}`);
  return m;
}

/** A room with a host and `guests` guests, all welcomed, host's peer-joined messages consumed. */
async function room(guests: number, body: Record<string, unknown> = {}) {
  const code = await createRoom(body);
  const host = await connect(code);
  host.hello("host");
  const hostWelcome = await welcomed(host);
  const gs: { client: Client; id: string }[] = [];
  for (let i = 0; i < guests; i++) {
    const client = await connect(code);
    client.hello("guest");
    const w = await welcomed(client);
    expect(await host.next()).toEqual({ t: "peer-joined", peerId: w.you });
    gs.push({ client, id: w.you });
  }
  return { code, host, hostWelcome, guests: gs };
}

const stub = (code: string) => env.ROOM.getByName(`${GAME}:${code}`);

describe("HTTP routes", () => {
  it("creates a room with a 6-character code from the safe alphabet", async () => {
    const code = await createRoom();
    expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/);
  });

  it("rejects a bad create body", async () => {
    const res = await exports.default.fetch(
      new Request("http://signal.test/rooms", { method: "POST", body: JSON.stringify({ gameId: "Bad Id!" }) }),
    );
    expect(res.status).toBe(400);
  });

  it("rejects a WebSocket route without an upgrade header", async () => {
    const res = await exports.default.fetch(new Request(`http://signal.test/rooms/ABCDEF/ws?gameId=${GAME}`));
    expect(res.status).toBe(426);
  });

  it("rejects a malformed room code", async () => {
    const res = await exports.default.fetch(
      new Request(`http://signal.test/rooms/abc/ws?gameId=${GAME}`, { headers: { Upgrade: "websocket" } }),
    );
    expect(res.status).toBe(400);
  });
});

describe("joining", () => {
  it("welcomes the host with STUN plus the configured TURN relay", async () => {
    const { hostWelcome } = await room(0);
    expect(hostWelcome.hostId).toBe(hostWelcome.you);
    expect(hostWelcome.peers).toEqual([]);
    expect(hostWelcome.turnAvailable).toBe(true);
    expect(hostWelcome.iceServers).toEqual([
      { urls: "stun:stun.l.google.com:19302" },
      {
        urls: [
          "turn:global.relay.metered.ca:80",
          "turn:global.relay.metered.ca:80?transport=tcp",
          "turn:global.relay.metered.ca:443",
          "turns:global.relay.metered.ca:443?transport=tcp",
        ],
        username: "test-user",
        credential: "test-pass",
      },
    ]);
    expect(hostWelcome.resumeToken).toMatch(/^[0-9a-f]{32}$/);
  });

  it("tells the host when a guest joins and leaves", async () => {
    const { host, hostWelcome, guests } = await room(1);
    const g = guests[0]!;
    expect(g.id).not.toBe(hostWelcome.you);
    g.client.ws.close(1000);
    expect(await host.next()).toEqual({ t: "peer-left", peerId: g.id });
  });

  it("requires the host to connect first", async () => {
    const code = await createRoom();
    const guest = await connect(code);
    guest.hello("guest");
    expect(await guest.next()).toMatchObject({ t: "error", code: "closed" });
  });

  it("rejects a version mismatch", async () => {
    const { code } = await room(0);
    const guest = await connect(code);
    guest.hello("guest", { version: "0.9.0" });
    expect(await guest.next()).toMatchObject({ t: "error", code: "version" });
  });

  it("rejects a gameId mismatch in hello", async () => {
    const { code } = await room(0);
    const guest = await connect(code);
    guest.hello("guest", { gameId: "other-game" });
    expect(await guest.next()).toMatchObject({ t: "error", code: "game" });
  });

  it("keeps different games' rooms apart", async () => {
    const { code } = await room(0);
    const guest = await connect(code, "other-game");
    expect(await guest.next()).toMatchObject({ t: "error", code: "closed" });
  });

  it("rejects an unknown room", async () => {
    const guest = await connect("ZZZZZZ");
    expect(await guest.next()).toMatchObject({ t: "error", code: "closed" });
  });

  it("enforces the room cap", async () => {
    const { code } = await room(1, { maxPlayers: 2 });
    const extra = await connect(code);
    extra.hello("guest");
    expect(await extra.next()).toMatchObject({ t: "error", code: "full" });
  });

  it("rejects a second host", async () => {
    const { code } = await room(0);
    const other = await connect(code);
    other.hello("host");
    expect(await other.next()).toMatchObject({ t: "error", code: "bad-message" });
  });

  it("releases a code that never gets a host", async () => {
    const code = await createRoom();
    expect(await runDurableObjectAlarm(stub(code))).toBe(true);
    const host = await connect(code);
    expect(await host.next()).toMatchObject({ t: "error", code: "closed" });
  });
});

describe("signal relay", () => {
  const offer = { sdp: { type: "offer", sdp: "v=0" } };

  it("relays guest to host and host to guest, stamping the real sender over a spoofed from", async () => {
    const { host, hostWelcome, guests } = await room(1);
    const g = guests[0]!;
    g.client.send({ t: "signal", to: hostWelcome.you, from: "spoofed", data: offer });
    expect(await host.next()).toEqual({ t: "signal", from: g.id, data: offer });

    const cand = { candidate: { candidate: "candidate:1 1 udp 1 1.2.3.4 5 typ host", sdpMid: "0", sdpMLineIndex: 0 } };
    host.send({ t: "signal", to: g.id, from: "spoofed", data: cand });
    expect(await g.client.next()).toEqual({ t: "signal", from: hostWelcome.you, data: cand });
  });

  it("rejects a guest signaling another guest", async () => {
    const { host, guests } = await room(2);
    const [a, b] = [guests[0]!, guests[1]!];
    a.client.send({ t: "signal", to: b.id, data: offer });
    expect(await a.client.next()).toMatchObject({ t: "error", code: "bad-message" });
    await b.client.expectNothing();
    await host.expectNothing();
  });

  it("rejects a signal before hello, malformed JSON and oversized messages", async () => {
    const { code } = await room(0);
    const c = await connect(code);
    c.send({ t: "signal", to: "x", data: offer });
    expect(await c.next()).toMatchObject({ t: "error", code: "bad-message" });
    c.send("{not json");
    expect(await c.next()).toMatchObject({ t: "error", code: "bad-message" });
    c.send("x".repeat(17 * 1024));
    expect(await c.next()).toMatchObject({ t: "error", code: "bad-message" });
  });

  it("closes a socket that floods messages", async () => {
    const { hostWelcome, guests } = await room(1);
    const g = guests[0]!;
    for (let i = 0; i < 60; i++) g.client.send({ t: "signal", to: hostWelcome.you, data: offer });
    let m: ServerMessage;
    do m = await g.client.next();
    while (m.t !== "error");
    expect(m).toMatchObject({ code: "rate" });
  });
});

describe("host reconnect grace", () => {
  it("closes the room for everyone when the host closes normally", async () => {
    const { host, guests } = await room(1);
    host.ws.close(1000);
    expect(await guests[0]!.client.next()).toEqual({ t: "room-closed", reason: "host-closed" });
  });

  it("closes the room when the grace expires", async () => {
    const { code, host, guests } = await room(1);
    const g = guests[0]!;
    host.ws.close(1001);
    expect(await g.client.next()).toMatchObject({ t: "host-reconnecting" });
    expect(await runDurableObjectAlarm(stub(code))).toBe(true);
    expect(await g.client.next()).toEqual({ t: "room-closed", reason: "host-left" });

    const late = await connect(code);
    late.hello("guest");
    expect(await late.next()).toMatchObject({ t: "error", code: "closed" });
  });

  it("lets the host resume with its token inside the grace", async () => {
    const { code, host, hostWelcome, guests } = await room(1);
    const g = guests[0]!;
    host.ws.close(1001);
    const away = await g.client.next();
    expect(away).toMatchObject({ t: "host-reconnecting" });
    if (away.t === "host-reconnecting") expect(away.until).toBeGreaterThan(Date.now());

    const back = await connect(code);
    back.hello("host", { resumeToken: hostWelcome.resumeToken });
    const w = await welcomed(back);
    expect(w.you).toBe(hostWelcome.you);
    expect(w.peers).toEqual([g.id]);
    expect(await g.client.next()).toEqual({ t: "host-back" });
    expect(await runDurableObjectAlarm(stub(code))).toBe(false);
  });

  it("refuses a host resume with the wrong token", async () => {
    const { code, host, guests } = await room(1);
    host.ws.close(1001);
    await guests[0]!.client.next();
    const imposter = await connect(code);
    imposter.hello("host", { resumeToken: "0".repeat(32) });
    expect(await imposter.next()).toMatchObject({ t: "error", code: "closed" });
  });

  it("tells a guest who joins during the grace that the host is away", async () => {
    const { code, host, hostWelcome, guests } = await room(1);
    host.ws.close(1001);
    await guests[0]!.client.next();
    const late = await connect(code);
    late.hello("guest");
    const w = await welcomed(late);
    expect(w.hostId).toBe(hostWelcome.you);
    expect(await late.next()).toMatchObject({ t: "host-reconnecting" });
  });
});

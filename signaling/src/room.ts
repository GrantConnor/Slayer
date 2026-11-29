import { DurableObject } from "cloudflare:workers";
import {
  clientMessage,
  HOST_GRACE_MS,
  MAX_MESSAGE_BYTES,
  MAX_PLAYERS,
  RATE_BURST,
  RATE_PER_SECOND,
  UNCLAIMED_ROOM_MS,
  type CreateRoomBody,
  type ErrorCode,
  type HelloMessage,
  type IceServer,
  type ServerMessage,
  type SignalData,
} from "./protocol";
import { newPeerId, newToken } from "./random";
import { err, ok, type Result } from "./result";

/** Persisted room state. Absent = no such room (never created, or already closed). */
type Meta = {
  gameId: string;
  version: string;
  maxPlayers: number;
  /** Set once the host has said hello. Until then the room is "unclaimed". */
  hostId: string | null;
  hostToken: string | null;
  /** Epoch ms when the host's reconnect grace ends, while the host is away. */
  hostAwayUntil: number | null;
};

/** Per-socket state that survives hibernation. `role` is null until a valid hello. */
type Attachment = { peerId: string | null; role: "host" | "guest" | null };

type Bucket = { tokens: number; at: number };

const STUN: IceServer = { urls: "stun:stun.l.google.com:19302" };
/** Sockets allowed beyond the player cap, for clients that have not said hello yet. */
const PENDING_SLACK = 2;

export class Room extends DurableObject<Env> {
  private buckets = new WeakMap<WebSocket, Bucket>();

  /** RPC from the Worker: claim this code for a new room. Fails if the code is in use. */
  async reserve(body: CreateRoomBody): Promise<Result<null, "taken">> {
    const existing = await this.ctx.storage.get<Meta>("meta");
    if (existing) return err("taken");
    const meta: Meta = {
      gameId: body.gameId,
      version: body.version,
      maxPlayers: body.maxPlayers ?? MAX_PLAYERS,
      hostId: null,
      hostToken: null,
      hostAwayUntil: null,
    };
    await this.ctx.storage.put("meta", meta);
    await this.ctx.storage.setAlarm(Date.now() + UNCLAIMED_ROOM_MS);
    return ok(null);
  }

  override async fetch(_req: Request): Promise<Response> {
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ peerId: null, role: null } satisfies Attachment);

    const meta = await this.ctx.storage.get<Meta>("meta");
    if (!meta) {
      this.reject(server, "closed", "no such room");
    } else if (this.ctx.getWebSockets().length > meta.maxPlayers + PENDING_SLACK) {
      this.reject(server, "full", "too many connections");
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer): Promise<void> {
    if (!this.takeToken(ws)) return this.reject(ws, "rate", "too many messages");
    if (typeof raw !== "string") return this.sendError(ws, "bad-message", "binary frames are not supported");
    if (new TextEncoder().encode(raw).byteLength > MAX_MESSAGE_BYTES) {
      return this.sendError(ws, "bad-message", `message exceeds ${MAX_MESSAGE_BYTES} bytes`);
    }

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return this.sendError(ws, "bad-message", "invalid JSON");
    }
    const parsed = clientMessage.safeParse(json);
    if (!parsed.success) return this.sendError(ws, "bad-message", parsed.error.issues[0]?.message ?? "invalid message");

    const msg = parsed.data;
    if (msg.t === "hello") return this.onHello(ws, msg);
    return this.onSignal(ws, msg.to, msg.data);
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    // Reply to complete the close handshake. Reserved codes can't be sent back.
    ws.close([1004, 1005, 1006, 1015].includes(code) ? 1000 : code, reason);

    const att = attachmentOf(ws);
    if (att.role === null || att.peerId === null) return;
    const meta = await this.ctx.storage.get<Meta>("meta");
    if (!meta) return; // room already closed

    if (att.role === "guest") {
      const host = this.hostSocket(ws);
      if (host) send(host, { t: "peer-left", peerId: att.peerId });
      return;
    }

    if (code === 1000) return this.closeRoom("host-closed");
    const until = Date.now() + HOST_GRACE_MS;
    await this.ctx.storage.put("meta", { ...meta, hostAwayUntil: until } satisfies Meta);
    await this.ctx.storage.setAlarm(until);
    for (const g of this.guests(ws)) send(g.ws, { t: "host-reconnecting", until });
  }

  override async alarm(): Promise<void> {
    const meta = await this.ctx.storage.get<Meta>("meta");
    if (!meta) return;
    if (meta.hostId === null) return this.closeRoom(null); // never claimed: release the code
    // The only other alarm is the host's grace; a returning host deletes it, so if we got here they are gone.
    if (meta.hostAwayUntil !== null && !this.hostSocket(null)) return this.closeRoom("host-left");
  }

  private async onHello(ws: WebSocket, hello: HelloMessage): Promise<void> {
    if (attachmentOf(ws).role !== null) return this.sendError(ws, "bad-message", "hello already received");
    const meta = await this.ctx.storage.get<Meta>("meta");
    if (!meta) return this.reject(ws, "closed", "room is closed");
    if (hello.gameId !== meta.gameId) return this.reject(ws, "game", "wrong game for this room");
    if (hello.version !== meta.version) {
      return this.reject(ws, "version", `room runs version ${meta.version}, you have ${hello.version}`);
    }
    return hello.role === "host" ? this.helloHost(ws, meta, hello.resumeToken) : this.helloGuest(ws, meta);
  }

  private async helloHost(ws: WebSocket, meta: Meta, resumeToken: string | undefined): Promise<void> {
    let next: Meta;
    if (meta.hostId === null) {
      next = { ...meta, hostId: newPeerId(), hostToken: newToken() };
    } else if (this.hostSocket(ws)) {
      return this.reject(ws, "bad-message", "room already has a host");
    } else if (meta.hostAwayUntil !== null && resumeToken !== undefined && resumeToken === meta.hostToken) {
      next = { ...meta, hostAwayUntil: null };
    } else {
      return this.reject(ws, "closed", "invalid resume token");
    }
    const hostId = next.hostId as string;
    const hostToken = next.hostToken as string;

    await this.ctx.storage.put("meta", next);
    await this.ctx.storage.deleteAlarm();
    ws.serializeAttachment({ peerId: hostId, role: "host" } satisfies Attachment);

    const ice = this.iceServers();
    send(ws, {
      t: "welcome",
      you: hostId,
      hostId,
      peers: this.guests(null).map((g) => g.peerId),
      iceServers: ice.servers,
      turnAvailable: ice.turnAvailable,
      resumeToken: hostToken,
    });
    if (meta.hostAwayUntil !== null) for (const g of this.guests(null)) send(g.ws, { t: "host-back" });
  }

  private async helloGuest(ws: WebSocket, meta: Meta): Promise<void> {
    if (meta.hostId === null) return this.reject(ws, "closed", "room has no host yet");
    const others = this.guests(ws);
    if (others.length >= meta.maxPlayers - 1) return this.reject(ws, "full", "room is full");

    const peerId = newPeerId();
    ws.serializeAttachment({ peerId, role: "guest" } satisfies Attachment);
    const ice = this.iceServers();

    send(ws, {
      t: "welcome",
      you: peerId,
      hostId: meta.hostId,
      peers: this.guests(ws).map((g) => g.peerId),
      iceServers: ice.servers,
      turnAvailable: ice.turnAvailable,
      resumeToken: newToken(),
    });
    const host = this.hostSocket(null);
    if (host) send(host, { t: "peer-joined", peerId });
    else if (meta.hostAwayUntil !== null) send(ws, { t: "host-reconnecting", until: meta.hostAwayUntil });
  }

  /**
   * Relays a signal, stamping the real sender. A signal addressed to a peer that is not connected
   * (left, or the host is inside its grace window) is dropped: it would be stale by the time they return.
   */
  private onSignal(ws: WebSocket, to: string, data: SignalData): void {
    const me = attachmentOf(ws);
    if (me.role === null || me.peerId === null) return this.sendError(ws, "bad-message", "say hello first");

    if (me.role === "guest") {
      const host = this.hostSocket(null);
      if (!host || attachmentOf(host).peerId !== to) {
        if (host) return this.sendError(ws, "bad-message", "guests may only signal the host");
        return;
      }
      return send(host, { t: "signal", from: me.peerId, data });
    }

    const target = this.guests(null).find((g) => g.peerId === to);
    if (target) send(target.ws, { t: "signal", from: me.peerId, data });
  }

  private async closeRoom(reason: "host-left" | "host-closed" | null): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) {
      if (reason) send(ws, { t: "room-closed", reason });
      closeQuietly(ws, 1000, "room closed");
    }
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  private hostSocket(exclude: WebSocket | null): WebSocket | undefined {
    return this.ctx.getWebSockets().find((ws) => ws !== exclude && attachmentOf(ws).role === "host");
  }

  private guests(exclude: WebSocket | null): { ws: WebSocket; peerId: string }[] {
    const out: { ws: WebSocket; peerId: string }[] = [];
    for (const ws of this.ctx.getWebSockets()) {
      const att = attachmentOf(ws);
      if (ws !== exclude && att.role === "guest" && att.peerId !== null) out.push({ ws, peerId: att.peerId });
    }
    return out;
  }

  private takeToken(ws: WebSocket): boolean {
    const now = Date.now();
    const b = this.buckets.get(ws) ?? { tokens: RATE_BURST, at: now };
    b.tokens = Math.min(RATE_BURST, b.tokens + ((now - b.at) / 1000) * RATE_PER_SECOND);
    b.at = now;
    this.buckets.set(ws, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  private sendError(ws: WebSocket, code: ErrorCode, message: string): void {
    send(ws, { t: "error", code, message });
  }

  /** Sends a fatal error and closes the socket with "policy violation". */
  private reject(ws: WebSocket, code: ErrorCode, message: string): void {
    send(ws, { t: "error", code, message });
    closeQuietly(ws, 1008, code);
  }

  /** STUN always, plus TURN when the relay host and its static credential are configured. */
  private iceServers(): { servers: IceServer[]; turnAvailable: boolean } {
    const { TURN_HOST: host, TURN_USERNAME: username, TURN_CREDENTIAL: credential } = this.env;
    if (!host || !username || !credential) return { servers: [STUN], turnAvailable: false };
    const turn = [`turn:${host}:80`, `turn:${host}:80?transport=tcp`, `turn:${host}:443`, `turns:${host}:443?transport=tcp`];
    return { servers: [STUN, { urls: turn, username, credential }], turnAvailable: true };
  }
}

function attachmentOf(ws: WebSocket): Attachment {
  return (ws.deserializeAttachment() as Attachment | null) ?? { peerId: null, role: null };
}

function send(ws: WebSocket, msg: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

/** close() on a socket that is already closing throws, so only close open ones. */
function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
}

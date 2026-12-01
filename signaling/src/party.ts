import { DurableObject } from "cloudflare:workers";
import {
  cleanName,
  NPC_ID,
  PARTY_MAX_MESSAGE_BYTES,
  PARTY_MAX_PLAYERS,
  PARTY_RATE_BURST,
  PARTY_RATE_PER_SECOND,
  partyClientMessage,
  PENDING_SLACK,
  UNCLAIMED_PARTY_MS,
  type Appearance,
  type Msg,
  type PartyErrorCode,
  type RaidEndReason,
} from "./party-protocol";
import { newPeerId } from "./random";
import { err, ok, type Result } from "./result";

/**
 * One Slayer Hub party. The room is the server: it owns the roster, the leader, the destination the
 * leader picked, which encounter each player is in, who simulates each encounter, death locks, kill
 * de-duplication and trades. Players simulate monsters (one owner per encounter) and roll their own
 * damage and loot, as before.
 *
 * Uses standard (non-hibernating) WebSockets: the object stays in memory while anyone is connected,
 * so all routing state lives in fields. A party is always busy (players send state at 2–15 Hz), so
 * hibernation would never save anything.
 */

type Meta = { version: string };
type Socket = { id: string | null; tokens: number; at: number };
type Member = { name: string; appearance: Appearance; biome: number | null; health: number };
type Arena = {
  owner: string;
  epoch: string;
  seq: number;
  world: Msg<"arena-world"> | null;
  ids: Set<string>;
  kills: Set<string>;
  locked: Set<string>;
  lockedNames: Set<string>;
  credit: Map<string, Set<string>>;
  raid: boolean;
};
type Offer = NonNullable<Msg<"trade">["offer"]>;
type Trade = {
  id: string;
  ids: [string, string];
  offers: Record<string, Offer>;
  accept: Set<string>;
  ready: Set<string>;
  rev: number;
  phase: "invite" | "open" | "prepare";
  until: number;
};

const SEEN_LIMIT = 4096;
const KILLS_LIMIT = 256;
const TRADE_CHECK_MS = 500;
const emptyOffer = (): Offer => ({ items: [], gold: 0, free: 28 });

export class Party extends DurableObject<Env> {
  private meta: Meta | null = null;
  private sockets = new Map<WebSocket, Socket>();
  /** Insertion order is join order: the longest-standing member takes over as leader. */
  private members = new Map<string, Member>();
  private socketOf = new Map<string, WebSocket>();
  private leader: string | null = null;
  private destination = "";
  private destRaid = false;
  private raidParty = new Set<string>();
  private raidPreparing = false;
  private raidSignature = "";
  private arenas = new Map<string, Arena>();
  private arenaOf = new Map<string, string>();
  private trades = new Map<string, Trade>();
  private busy = new Map<string, string>();
  private tradesCheckedAt = 0;
  private seen = new Set<string>();

  /** RPC from the Worker: claim this code for a new party. Fails if the code is in use. */
  async reserve(body: { version: string }): Promise<Result<null, "taken">> {
    if (await this.ctx.storage.get<Meta>("meta")) return err("taken");
    this.meta = { version: body.version };
    await this.ctx.storage.put("meta", this.meta);
    await this.ctx.storage.setAlarm(Date.now() + UNCLAIMED_PARTY_MS);
    return ok(null);
  }

  override async fetch(_req: Request): Promise<Response> {
    this.meta ??= (await this.ctx.storage.get<Meta>("meta")) ?? null;
    const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
    server.accept();
    if (!this.meta) {
      reject(server, "closed", "no such party");
    } else if (this.sockets.size >= PARTY_MAX_PLAYERS + PENDING_SLACK) {
      reject(server, "full", "too many connections");
    } else {
      this.sockets.set(server, { id: null, tokens: PARTY_RATE_BURST, at: Date.now() });
      server.addEventListener("message", (e) => this.onMessage(server, e.data));
      server.addEventListener("close", (e) => {
        closeQuietly(server, [1004, 1005, 1006, 1015].includes(e.code) ? 1000 : e.code, "bye");
        this.onGone(server);
      });
      server.addEventListener("error", () => this.onGone(server));
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  /** Releases a code nobody claimed. A party that has had players ends when the last one leaves. */
  override async alarm(): Promise<void> {
    if (this.members.size === 0) await this.endParty();
  }

  // ---------- transport ----------

  private onMessage(ws: WebSocket, raw: string | ArrayBuffer): void {
    const sock = this.sockets.get(ws);
    if (!sock) return;
    if (!takeToken(sock)) return reject(ws, "rate", "too many messages");
    if (typeof raw !== "string") return sendError(ws, "bad-message", "binary frames are not supported");
    if (new TextEncoder().encode(raw).byteLength > PARTY_MAX_MESSAGE_BYTES) {
      return sendError(ws, "bad-message", `message exceeds ${PARTY_MAX_MESSAGE_BYTES} bytes`);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return sendError(ws, "bad-message", "invalid JSON");
    }
    const parsed = partyClientMessage.safeParse(json);
    if (!parsed.success) return sendError(ws, "bad-message", parsed.error.issues[0]?.message ?? "invalid message");
    const msg = parsed.data;

    if (sock.id === null) {
      if (msg.t !== "hello") return sendError(ws, "bad-message", "say hello first");
      return this.onHello(ws, sock, msg);
    }
    const from = sock.id;
    this.expireTrades();
    switch (msg.t) {
      case "hello":
        return sendError(ws, "bad-message", "hello already received");
      case "appearance": {
        const m = this.members.get(from);
        if (m) m.appearance = msg.appearance;
        return this.broadcastRoster();
      }
      case "state": {
        const m = this.members.get(from);
        if (m) {
          m.biome = msg.biome;
          m.health = msg.health;
        }
        return this.relay(from, { ...msg, id: from });
      }
      case "damage-splat":
        return this.relay(from, { ...msg, from });
      case "heal-splat":
        if (this.members.get(from)?.biome !== msg.biome) return;
        return this.relay(from, { ...msg, from });
      case "trade":
        return this.onTrade(from, msg);
      case "arena-enter":
        return this.onArenaEnter(from, msg);
      case "arena-raid-start":
        if (from === this.leader && this.destRaid) this.raidPreparing = false;
        return;
      case "arena-abort":
        if (this.destRaid && (from === this.leader || this.raidParty.has(from))) this.abortRaid(msg.reason);
        return;
      default:
        return this.onArena(from, msg);
    }
  }

  private onHello(ws: WebSocket, sock: Socket, hello: Msg<"hello">): void {
    const meta = this.meta as Meta;
    if (hello.version !== meta.version) {
      return reject(ws, "version", `room runs version ${meta.version}, you have ${hello.version}`);
    }
    const name = cleanName(hello.name);
    if (!name) return reject(ws, "name", "player name must be 1 to 20 characters");
    if (this.members.size >= PARTY_MAX_PLAYERS) return reject(ws, "full", "party is full");

    const id = newPeerId();
    sock.id = id;
    this.members.set(id, { name, appearance: hello.appearance, biome: null, health: 1 });
    this.socketOf.set(id, ws);
    this.leader ??= id;
    if (this.raidPreparing) this.raidParty.add(id);

    send(ws, { t: "welcome", you: id });
    this.broadcastRoster();
    send(ws, { t: "arena-destination", key: this.destination, raidPrepare: this.raidPreparing && this.raidParty.has(id) });
    this.publishRaid(true);
  }

  private onGone(ws: WebSocket): void {
    const sock = this.sockets.get(ws);
    if (!sock) return;
    this.sockets.delete(ws);
    const id = sock.id;
    if (id === null || !this.members.has(id)) return;

    const trade = this.trades.get(this.busy.get(id) ?? "");
    if (trade) this.endTrade(trade, "Trade cancelled: player disconnected.");
    this.members.delete(id);
    this.socketOf.delete(id);
    if (this.destRaid && this.raidParty.has(id)) this.abortRaid("disconnected");
    else {
      this.setArena(id, "");
      this.closeEmptyArena();
    }
    this.raidParty.delete(id);
    if (this.leader === id) this.leader = this.members.keys().next().value ?? null;

    if (this.members.size === 0) {
      void this.endParty();
      return;
    }
    this.broadcastRoster();
    this.publishRaid();
  }

  private async endParty(): Promise<void> {
    for (const ws of this.sockets.keys()) closeQuietly(ws, 1000, "party closed");
    this.sockets.clear();
    this.meta = null;
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  // ---------- roster ----------

  private broadcastRoster(): void {
    const members = [...this.members].map(([id, m]) => ({ id, name: m.name, leader: id === this.leader, appearance: m.appearance }));
    this.toAll({ t: "roster", members });
  }

  // ---------- encounters (was the host's hostArena) ----------

  private onArenaEnter(from: string, msg: Msg<"arena-enter">): void {
    const { key } = msg;
    if (!key) {
      if (this.destRaid && this.raidParty.has(from) && this.arenaOf.get(from) === this.destination) return this.abortRaid("abandoned");
      this.setArena(from, "");
      this.closeEmptyArena();
    } else if (from === this.leader && key !== this.destination) {
      const nextRaid = msg.raid === true;
      if (nextRaid && !this.destRaid) {
        this.raidParty = new Set(this.members.keys());
        this.raidPreparing = msg.prepare === true;
      }
      for (const id of [...this.arenaOf.keys()]) if (id !== from) this.setArena(id, "");
      this.destination = key;
      this.destRaid = nextRaid;
      if (!nextRaid) {
        this.raidParty.clear();
        this.raidPreparing = false;
      }
      this.setArena(from, key);
      for (const id of this.members.keys()) {
        if (!nextRaid) this.to(id, { t: "arena-destination", key });
        else {
          const inParty = this.raidParty.has(id);
          this.to(id, { t: "arena-destination", key, raidJoin: !this.raidPreparing && inParty, raidPrepare: this.raidPreparing && inParty });
        }
      }
    } else if (key === this.destination && this.arenas.has(key) && (!this.destRaid || this.raidParty.has(from))) {
      this.setArena(from, key);
    } else {
      this.to(from, { t: "arena-destination", key: this.destination, raidPrepare: this.raidPreparing && this.raidParty.has(from) });
    }
    this.publishRaid();
  }

  private onArena(
    from: string,
    msg: Msg<"arena-world" | "arena-hit" | "arena-kill" | "arena-unique" | "arena-impact" | "arena-special-end" | "arena-splats" | "arena-death">,
  ): void {
    const room = this.arenas.get(msg.key);
    if (!room || !room.ids.has(from) || room.epoch !== msg.epoch) return;
    const ownNpc = (mpId: string) => NPC_ID.test(mpId) && mpId.startsWith(`npc:${room.epoch}:`);
    const others = (p: string) => p !== from;

    switch (msg.t) {
      case "arena-unique":
        if (room.locked.has(from) || !ownNpc(msg.enemy) || !this.once(`unique|${from}|${msg.id}`)) return;
        return this.toArena(room, { ...msg, from }, others);
      case "arena-death":
        if (room.raid) return this.abortRaid("died");
        room.locked.add(from);
        room.lockedNames.add(this.members.get(from)?.name ?? "");
        for (const ids of room.credit.values()) ids.delete(from);
        this.to(from, { t: "arena-lock", key: msg.key, locked: true });
        // A dead simulator gives up ownership as soon as it reports death.
        this.setArena(from, "");
        if (room.ids.size && [...room.ids].every((p) => room.locked.has(p))) for (const p of [...room.ids]) this.setArena(p, "");
        this.closeEmptyArena();
        return this.publishRaid();
      case "arena-splats":
        if (room.locked.has(from)) return;
        return this.toArena(room, msg, others);
      case "arena-hit":
        // Only NPCs of this encounter may be damaged; never a player id.
        if (room.locked.has(from) || !ownNpc(msg.enemy) || from === room.owner) return;
        return this.to(room.owner, { ...msg, from });
    }

    if (from !== room.owner) return;
    switch (msg.t) {
      case "arena-impact":
      case "arena-special-end":
        return this.toArena(room, msg, (p) => p !== from && !room.locked.has(p));
      case "arena-world": {
        if (msg.seq <= room.seq) return;
        room.seq = msg.seq;
        room.world = msg;
        room.credit = new Map(
          msg.enemies
            .filter((e) => NPC_ID.test(e.mpId))
            .map((e) => [
              e.mpId,
              new Set(
                (e.mpCredit ?? [])
                  .filter((p): p is string => typeof p === "string" && this.members.has(p) && !room.locked.has(p))
                  .slice(0, PARTY_MAX_PLAYERS),
              ),
            ]),
        );
        return this.toArena(room, msg, others);
      }
      case "arena-kill": {
        const mpId = msg.enemy.mpId;
        if (!ownNpc(mpId) || room.kills.has(mpId)) return;
        room.kills.add(mpId);
        if (room.kills.size > KILLS_LIMIT) room.kills.delete(room.kills.values().next().value as string);
        const eligible = msg.eligible.filter((p) => room.ids.has(p) && !room.locked.has(p));
        this.toArena(room, { ...msg, eligible }, others);
        if (msg.enemy.boss === true) {
          const unlock = [...room.locked];
          room.locked.clear();
          room.lockedNames.clear();
          for (const p of new Set([...room.ids, ...unlock])) this.to(p, { t: "arena-lock", key: msg.key, locked: false });
        }
        return;
      }
    }
  }

  private setArena(id: string, key: string): void {
    const old = this.arenaOf.get(id) ?? "";
    if (old === key) return;
    if (old) {
      const room = this.arenas.get(old);
      this.arenaOf.delete(id);
      if (room) {
        room.ids.delete(id);
        if (!room.ids.size) this.arenas.delete(old);
        else if (room.owner === id) {
          room.owner = [...room.ids].find((p) => !room.locked.has(p)) ?? (room.ids.values().next().value as string);
          // Keep the epoch and NPC ids across the handover so hits and credit stay valid.
          const transfer = {
            t: "arena-transfer",
            key: old,
            owner: room.owner,
            epoch: room.epoch,
            seq: room.seq,
            enemies: room.world?.enemies ?? [],
            credit: [...room.credit].map(([npc, ids]) => ({ id: npc, ids: [...ids] })).slice(0, 24),
          };
          for (const p of room.ids) this.to(p, transfer);
        }
      }
    }
    if (!key) return;
    let room = this.arenas.get(key);
    if (!room) {
      room = {
        owner: id,
        epoch: crypto.randomUUID(),
        seq: 0,
        world: null,
        ids: new Set(),
        kills: new Set(),
        locked: new Set(),
        lockedNames: new Set(),
        credit: new Map(),
        raid: key === this.destination && this.destRaid,
      };
      this.arenas.set(key, room);
    }
    room.ids.add(id);
    this.arenaOf.set(id, key);
    if (room.lockedNames.has(this.members.get(id)?.name ?? "")) room.locked.add(id);
    this.to(id, { t: "arena-lock", key, locked: room.locked.has(id) });
    this.to(id, { t: "arena-owner", key, owner: room.owner, epoch: room.epoch });
    if (room.world && id !== room.owner) this.to(id, room.world);
  }

  private closeEmptyArena(): void {
    if (!this.destination || this.arenas.has(this.destination)) return;
    this.destination = "";
    this.destRaid = false;
    this.toAll({ t: "arena-destination", key: "" });
  }

  private abortRaid(reason: RaidEndReason): void {
    this.destination = "";
    this.destRaid = false;
    this.raidParty.clear();
    this.raidPreparing = false;
    for (const id of [...this.arenaOf.keys()]) this.setArena(id, "");
    this.toAll({ t: "arena-destination", key: "", reason });
    this.publishRaid();
  }

  /** Raid party and who is inside, so every client (and the encounter owner) can tell when the raid may start. */
  private publishRaid(force = false): void {
    const key = this.destRaid ? this.destination : "";
    const party = key ? [...this.raidParty] : [];
    const present = party.filter((p) => this.arenaOf.get(p) === key);
    const msg = { t: "arena-raid", key, party, present };
    const signature = JSON.stringify(msg);
    if (!force && signature === this.raidSignature) return;
    this.raidSignature = signature;
    this.toAll(msg);
  }

  // ---------- trades (was trading.js host()) ----------

  private inHub(id: string): boolean {
    const m = this.members.get(id);
    return !!m && m.biome === 0 && m.health > 0;
  }

  private onTrade(from: string, m: Msg<"trade">): void {
    const t = this.trades.get(m.id);
    if (m.op === "request") {
      const to = m.to;
      if (!to || from === to || !this.members.has(to) || this.busy.has(from) || this.busy.has(to) || !this.inHub(from) || !this.inHub(to) || t) {
        return this.to(from, { t: "trade", op: "end", id: m.id, reason: "Player is unavailable for trading." });
      }
      const next: Trade = {
        id: m.id,
        ids: [from, to],
        offers: { [from]: emptyOffer(), [to]: emptyOffer() },
        accept: new Set(),
        ready: new Set(),
        rev: 0,
        phase: "invite",
        until: Date.now() + 60_000,
      };
      this.trades.set(m.id, next);
      for (const id of next.ids) this.busy.set(id, m.id);
      return this.to(to, { t: "trade", op: "invite", id: m.id, from });
    }
    if (!t || !t.ids.includes(from)) return;
    if (m.op === "cancel") return this.endTrade(t, "Trade declined.");
    if (m.op === "join" && t.phase === "invite" && from === t.ids[1]) {
      if (!t.ids.every((id) => this.inHub(id))) return this.endTrade(t, "Trade unavailable outside the Hub.");
      t.phase = "open";
      t.until = Date.now() + 300_000;
      return this.publishTrade(t);
    }
    if (!t.ids.every((id) => this.inHub(id))) return this.endTrade(t, "Trade cancelled: player left the Hub.");
    if (m.op === "offer" && t.phase === "open" && m.offer) {
      t.offers[from] = m.offer;
      t.rev++;
      t.accept.clear();
      t.ready.clear();
      t.until = Date.now() + 300_000;
      return this.publishTrade(t);
    }
    if (m.op === "accept" && t.phase === "open" && m.rev === t.rev) {
      t.accept.add(from);
      if (t.accept.size === 2) {
        t.phase = "prepare";
        t.until = Date.now() + 15_000;
        return this.publishTrade(t, "prepare");
      }
      return this.publishTrade(t);
    }
    if (m.op === "ready" && t.phase === "prepare" && m.rev === t.rev) {
      if (m.ok !== true) return this.endTrade(t, "Trade cancelled: inventory or gold changed, or insufficient space.");
      t.ready.add(from);
      if (t.ready.size === 2) {
        const packets = t.ids.map((id) => [id, this.tradeState(t, id, "commit")] as const);
        this.trades.delete(t.id);
        for (const id of t.ids) this.busy.delete(id);
        for (const [id, p] of packets) this.to(id, p);
      }
    }
  }

  private tradeState(t: Trade, id: string, op: "state" | "prepare" | "commit") {
    const peer = t.ids.find((v) => v !== id) as string;
    return {
      t: "trade",
      op,
      id: t.id,
      peer,
      rev: t.rev,
      mine: t.offers[id],
      theirs: t.offers[peer],
      accepted: t.accept.has(id),
      otherAccepted: t.accept.has(peer),
    };
  }

  private publishTrade(t: Trade, op: "state" | "prepare" = "state"): void {
    for (const id of t.ids) this.to(id, this.tradeState(t, id, op));
  }

  private endTrade(t: Trade, reason: string): void {
    this.trades.delete(t.id);
    for (const id of t.ids) this.busy.delete(id);
    for (const id of t.ids) this.to(id, { t: "trade", op: "end", id: t.id, reason });
  }

  /** The host used to check every frame; the room checks at most every 500 ms, on incoming traffic. */
  private expireTrades(): void {
    const now = Date.now();
    if (now - this.tradesCheckedAt < TRADE_CHECK_MS) return;
    this.tradesCheckedAt = now;
    for (const t of [...this.trades.values()]) {
      if (now > t.until || !t.ids.every((id) => this.inHub(id))) this.endTrade(t, "Trade cancelled or expired.");
    }
  }

  // ---------- sending ----------

  private to(id: string, msg: object): void {
    const ws = this.socketOf.get(id);
    if (ws) send(ws, msg);
  }

  private toAll(msg: object): void {
    const text = JSON.stringify(msg);
    for (const ws of this.socketOf.values()) sendText(ws, text);
  }

  /** To every member except `from`. */
  private relay(from: string, msg: object): void {
    const text = JSON.stringify(msg);
    for (const [id, ws] of this.socketOf) if (id !== from) sendText(ws, text);
  }

  private toArena(room: Arena, msg: object, include: (id: string) => boolean): void {
    const text = JSON.stringify(msg);
    for (const id of room.ids) {
      const ws = this.socketOf.get(id);
      if (ws && include(id)) sendText(ws, text);
    }
  }

  private once(key: string): boolean {
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > SEEN_LIMIT) this.seen.delete(this.seen.values().next().value as string);
    return true;
  }
}

function takeToken(s: Socket): boolean {
  const now = Date.now();
  s.tokens = Math.min(PARTY_RATE_BURST, s.tokens + ((now - s.at) / 1000) * PARTY_RATE_PER_SECOND);
  s.at = now;
  if (s.tokens < 1) return false;
  s.tokens -= 1;
  return true;
}

function send(ws: WebSocket, msg: object): void {
  sendText(ws, JSON.stringify(msg));
}

function sendText(ws: WebSocket, text: string): void {
  if (ws.readyState === WebSocket.OPEN) ws.send(text);
}

function sendError(ws: WebSocket, code: PartyErrorCode, message: string): void {
  send(ws, { t: "error", code, message });
}

/** Sends a fatal error and closes the socket with "policy violation". */
function reject(ws: WebSocket, code: PartyErrorCode, message: string): void {
  sendError(ws, code, message);
  closeQuietly(ws, 1008, code);
}

/** close() on a socket that is already closing throws, so only close open ones. */
function closeQuietly(ws: WebSocket, code: number, reason: string): void {
  if (ws.readyState === WebSocket.OPEN) ws.close(code, reason);
}

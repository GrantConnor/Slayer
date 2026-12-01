import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { PARTY_RATE_BURST } from "../src/party-protocol";

const VERSION = "1.12.99";
type M = Record<string, any>;

/** A WebSocket client with an awaitable message queue. */
class Client {
  private queue: M[] = [];
  private waiters: ((m: M) => void)[] = [];
  closed: { code: number } | null = null;
  id = "";

  constructor(readonly ws: WebSocket) {
    ws.addEventListener("message", (e) => {
      const msg = JSON.parse(e.data as string) as M;
      const w = this.waiters.shift();
      if (w) w(msg);
      else this.queue.push(msg);
    });
    ws.addEventListener("close", (e) => {
      this.closed = { code: e.code };
    });
  }

  next(timeoutMs = 2000): Promise<M> {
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

  /** Skips messages until one of type `t` (and matching `where`) arrives. */
  async until(t: string, where: (m: M) => boolean = () => true): Promise<M> {
    for (;;) {
      const m = await this.next();
      if (m.t === t && where(m)) return m;
    }
  }

  async drain(ms = 60): Promise<M[]> {
    await new Promise((r) => setTimeout(r, ms));
    return this.queue.splice(0);
  }

  send(msg: unknown): void {
    this.ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  hello(name: string, extra: M = {}): void {
    this.send({ t: "hello", protocol: 2, version: VERSION, name, appearance: { weapon: "Bronze dagger" }, ...extra });
  }

  state(biome: number, extra: M = {}): void {
    this.send({ t: "state", s: 1, biome, x: 500, y: 0, health: 10, ...extra });
  }
}

async function createParty(): Promise<string> {
  const res = await exports.default.fetch(
    new Request("http://signal.test/parties", { method: "POST", body: JSON.stringify({ version: VERSION }) }),
  );
  expect(res.status).toBe(201);
  return ((await res.json()) as { code: string }).code;
}

async function connect(code: string): Promise<Client> {
  const res = await exports.default.fetch(new Request(`http://signal.test/parties/${code}/ws`, { headers: { Upgrade: "websocket" } }));
  expect(res.status).toBe(101);
  const ws = res.webSocket;
  if (!ws) throw new Error("no webSocket on upgrade response");
  ws.accept();
  return new Client(ws);
}

async function join(code: string, name: string): Promise<Client> {
  const c = await connect(code);
  c.hello(name);
  const w = await c.until("welcome");
  c.id = w.you;
  await c.drain();
  return c;
}

/** A party of `n` players, every queue drained. players[0] is the leader. */
async function party(n: number) {
  const code = await createParty();
  const players: Client[] = [];
  for (let i = 0; i < n; i++) {
    players.push(await join(code, `Player ${i + 1}`));
    for (const p of players) await p.drain(20);
  }
  return { code, players };
}

const KEY = "1|Goblin";
const npc = (epoch: string, n = 1) => `npc:${epoch}:${n}`;

/** Leader opens KEY; the others enter it. Returns the epoch. */
async function encounter(players: Client[]): Promise<string> {
  const [leader, ...rest] = players as [Client, ...Client[]];
  leader.send({ t: "arena-enter", key: KEY });
  const owner = await leader.until("arena-owner");
  expect(owner.owner).toBe(leader.id);
  for (const p of rest) {
    expect((await p.until("arena-destination")).key).toBe(KEY);
    p.send({ t: "arena-enter", key: KEY });
    expect((await p.until("arena-owner")).epoch).toBe(owner.epoch);
  }
  for (const p of players) await p.drain(20);
  return owner.epoch;
}

describe("party: joining", () => {
  it("welcomes players, makes the first the leader and sends everyone the roster", async () => {
    const code = await createParty();
    const a = await connect(code);
    a.hello("Alice");
    const w = await a.until("welcome");
    const roster = await a.until("roster");
    expect(roster.members).toEqual([{ id: w.you, name: "Alice", leader: true, appearance: { weapon: "Bronze dagger" } }]);
    expect(await a.until("arena-destination")).toMatchObject({ key: "" });

    const b = await connect(code);
    b.hello("  Bob  ");
    await b.until("welcome");
    const both = await a.until("roster");
    expect(both.members.map((m: M) => [m.name, m.leader])).toEqual([["Alice", true], ["Bob", false]]);
  });

  it("rejects the wrong game version, a bad name and a fifth player", async () => {
    const { code } = await party(4);
    const v = await connect(code);
    v.hello("Vee", { version: "0.0.1" });
    expect(await v.next()).toMatchObject({ t: "error", code: "version", message: `room runs version ${VERSION}, you have 0.0.1` });

    const n = await connect(code);
    n.hello("x".repeat(21));
    expect(await n.next()).toMatchObject({ t: "error", code: "name" });

    const f = await connect(code);
    f.hello("Fifth");
    expect(await f.next()).toMatchObject({ t: "error", code: "full" });
  });

  it("refuses an unknown code and requires hello first", async () => {
    const c = await connect("ABCDEF");
    expect(await c.next()).toMatchObject({ t: "error", code: "closed" });

    const code = await createParty();
    const d = await connect(code);
    d.state(0);
    expect(await d.next()).toMatchObject({ t: "error", code: "bad-message", message: "say hello first" });
  });

  it("passes leadership to the longest-standing player and ends the party when the last one leaves", async () => {
    const { code, players } = await party(3);
    const [a, b, c] = players as [Client, Client, Client];
    a.ws.close(1000);
    const roster = await b.until("roster");
    expect(roster.members.map((m: M) => [m.id, m.leader])).toEqual([[b.id, true], [c.id, false]]);
    b.ws.close(1000);
    expect((await c.until("roster", (m) => m.members.length === 1)).members).toMatchObject([{ id: c.id, leader: true }]);
    c.ws.close(1000);
    await new Promise((r) => setTimeout(r, 50));
    const late = await connect(code);
    late.hello("Late");
    expect(await late.next()).toMatchObject({ t: "error", code: "closed" });
  });
});

describe("party: relays", () => {
  it("relays state to the others with the sender's id, never back to the sender", async () => {
    const { players } = await party(3);
    const [a, b, c] = players as [Client, Client, Client];
    a.state(0, { id: "spoofed" });
    expect(await b.next()).toMatchObject({ t: "state", id: a.id, biome: 0 });
    expect(await c.next()).toMatchObject({ t: "state", id: a.id });
    expect(await a.drain()).toEqual([]);
  });

  it("stamps the sender on splats and drops a heal splat from another biome", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    a.state(1);
    await b.next();
    a.send({ t: "damage-splat", biome: 1, x: 1, y: 1, amount: 5, tint: "normal", from: "spoofed" });
    expect(await b.next()).toMatchObject({ t: "damage-splat", from: a.id });
    a.send({ t: "heal-splat", biome: 2, x: 1, y: 1, amount: 5 });
    expect(await b.drain()).toEqual([]);
  });
});

describe("party: encounters", () => {
  it("only the leader picks the destination; the first entrant owns the simulation", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    b.send({ t: "arena-enter", key: "2|Cow" });
    expect(await b.until("arena-destination")).toMatchObject({ key: "" });
    const epoch = await encounter(players);
    expect(epoch).toMatch(/^[0-9a-f-]{36}$/);
    void a;
  });

  it("routes the owner's world to followers and a late entrant, and follower hits to the owner", async () => {
    const { players } = await party(3);
    const [a, b, c] = players as [Client, Client, Client];
    const epoch = await encounter([a, b]);
    const world = { t: "arena-world", key: KEY, epoch, seq: 1, enemies: [{ mpId: npc(epoch), name: "Goblin", mpCredit: [b.id] }] };
    a.send(world);
    expect(await b.next()).toEqual(world);
    b.send({ ...world, seq: 2 }); // not the owner: ignored
    expect(await a.drain()).toEqual([]);

    c.send({ t: "arena-enter", key: KEY });
    expect(await c.until("arena-owner")).toMatchObject({ owner: a.id, epoch });
    expect(await c.next()).toEqual(world);

    b.send({ t: "arena-hit", key: KEY, epoch, enemy: npc(epoch), damage: 7, defence: 1, from: "spoofed" });
    expect(await a.next()).toMatchObject({ t: "arena-hit", enemy: npc(epoch), damage: 7, from: b.id });
    b.send({ t: "arena-hit", key: KEY, epoch, enemy: "npc:00000000-0000-0000-0000-000000000000:1", damage: 7, defence: 1 });
    expect(await a.drain()).toEqual([]);
  });

  it("hands the simulation to the next player, with the last world and credit, when the owner leaves", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    const epoch = await encounter(players);
    const enemies = [{ mpId: npc(epoch), name: "Goblin", mpCredit: [a.id, b.id] }];
    a.send({ t: "arena-world", key: KEY, epoch, seq: 3, enemies });
    await b.next();
    a.send({ t: "arena-enter", key: "" });
    expect(await b.until("arena-transfer")).toEqual({
      t: "arena-transfer", key: KEY, owner: b.id, epoch, seq: 3, enemies, credit: [{ id: npc(epoch), ids: [a.id, b.id] }],
    });
  });

  it("closes the destination when its encounter empties", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    await encounter([a]);
    await b.drain();
    a.send({ t: "arena-enter", key: "" });
    expect(await b.until("arena-destination")).toMatchObject({ key: "" });
  });

  it("locks a dead player out until the boss dies, and de-duplicates kills", async () => {
    const { players } = await party(3);
    const [a, b, c] = players as [Client, Client, Client];
    const epoch = await encounter(players);
    b.send({ t: "arena-death", key: KEY, epoch });
    expect(await b.until("arena-lock")).toMatchObject({ locked: true });
    b.send({ t: "arena-enter", key: KEY }); // re-entering keeps the lock
    expect(await b.until("arena-lock")).toMatchObject({ locked: true });

    const kill = { t: "arena-kill", key: KEY, epoch, enemy: { mpId: npc(epoch), boss: true }, eligible: [a.id, b.id, c.id] };
    a.send(kill);
    expect(await c.until("arena-kill")).toMatchObject({ eligible: [a.id, c.id] });
    expect(await b.until("arena-lock")).toMatchObject({ locked: false });
    a.send(kill);
    expect((await c.drain()).filter((m) => m.t === "arena-kill")).toEqual([]);
  });

  it("relays a unique drop once per drop id", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    const epoch = await encounter(players);
    const drop = { t: "arena-unique", key: KEY, epoch, id: "drop-1", enemy: npc(epoch), boss: "Nex", item: "Zaryte bow", count: 1 };
    b.send(drop);
    b.send(drop);
    expect(await a.next()).toMatchObject({ t: "arena-unique", from: b.id });
    expect(await a.drain()).toEqual([]);
  });
});

describe("party: raids", () => {
  const RAID = "7|Tree Sentinel";

  it("tracks who is present while preparing and aborts the raid when a member disconnects", async () => {
    const { players } = await party(3);
    const [a, b, c] = players as [Client, Client, Client];
    a.send({ t: "arena-enter", key: RAID, raid: true, prepare: true });
    expect(await b.until("arena-destination")).toEqual({ t: "arena-destination", key: RAID, raidJoin: false, raidPrepare: true });
    expect(await b.until("arena-raid")).toEqual({ t: "arena-raid", key: RAID, party: [a.id, b.id, c.id], present: [a.id] });
    b.send({ t: "arena-enter", key: RAID });
    expect(await c.until("arena-raid", (m) => m.present.length === 2)).toMatchObject({ present: [a.id, b.id] });

    c.ws.close(1001);
    expect(await a.until("arena-destination", (m) => m.key === "")).toEqual({ t: "arena-destination", key: "", reason: "disconnected" });
    expect(await b.until("arena-raid", (m) => m.key === "")).toEqual({ t: "arena-raid", key: "", party: [], present: [] });
  });

  it("lets the leader cancel and treats a death in a raid as the end of the run", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    a.send({ t: "arena-enter", key: RAID, raid: true, prepare: true });
    await b.until("arena-destination");
    a.send({ t: "arena-abort", reason: "cancelled" });
    expect(await b.until("arena-destination")).toEqual({ t: "arena-destination", key: "", reason: "cancelled" });

    await a.drain();
    await b.drain();
    a.send({ t: "arena-enter", key: RAID, raid: true });
    const owner = await a.until("arena-owner");
    expect(await b.until("arena-destination")).toMatchObject({ key: RAID, raidJoin: true });
    a.send({ t: "arena-death", key: RAID, epoch: owner.epoch });
    expect(await b.until("arena-destination")).toEqual({ t: "arena-destination", key: "", reason: "died" });
  });
});

describe("party: trades", () => {
  it("brokers a trade between two players in the Hub", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    a.state(0);
    b.state(0);
    await a.next();
    await b.next();
    a.send({ t: "trade", op: "request", id: "t1", to: b.id });
    expect(await b.next()).toEqual({ t: "trade", op: "invite", id: "t1", from: a.id });
    b.send({ t: "trade", op: "join", id: "t1" });
    expect(await a.next()).toMatchObject({ t: "trade", op: "state", id: "t1", peer: b.id, rev: 0 });
    const offer = { items: [{ name: "Rune scimitar", qty: 1 }], gold: 5, free: 27 };
    await b.next();
    a.send({ t: "trade", op: "offer", id: "t1", offer });
    expect(await b.next()).toMatchObject({ op: "state", rev: 1, theirs: offer });
    await a.next();
    for (const p of [a, b]) p.send({ t: "trade", op: "accept", id: "t1", rev: 1 });
    expect(await a.until("trade", (m) => m.op === "prepare")).toMatchObject({ rev: 1, mine: offer });
    await b.until("trade", (m) => m.op === "prepare");
    for (const p of [a, b]) p.send({ t: "trade", op: "ready", id: "t1", rev: 1, ok: true });
    expect(await b.until("trade", (m) => m.op === "commit")).toMatchObject({ peer: a.id, theirs: offer });
  });

  it("refuses a trade with a player outside the Hub", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    a.state(0);
    b.state(3);
    await a.next();
    a.send({ t: "trade", op: "request", id: "t2", to: b.id });
    expect(await a.until("trade")).toMatchObject({ op: "end", reason: "Player is unavailable for trading." });
  });
});

describe("party: limits", () => {
  it("disconnects a socket that floods", async () => {
    const { players } = await party(2);
    const [a, b] = players as [Client, Client];
    for (let i = 0; i < PARTY_RATE_BURST * 2; i++) a.state(0, { s: i });
    expect(await a.until("error")).toMatchObject({ code: "rate" });
    expect((await b.until("roster")).members).toHaveLength(1);
  });
});

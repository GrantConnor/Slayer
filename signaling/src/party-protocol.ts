import { z } from "zod";

/**
 * Party protocol v2: the room is the server. Every player is a client of the room; the room takes the
 * routing role the hosting player used to have (roster, destination, encounter owners, trades).
 *
 * Game-specific on purpose (Slayer Hub). The room only checks what it needs to route safely. Each
 * client still validates every message it receives against the game's own data (monster names,
 * equipment, loot tables), exactly as it did when another player was the host.
 */

export const PARTY_PROTOCOL = 2;
export const PARTY_GAME_ID = "slayer-hub";
export const PARTY_MAX_PLAYERS = 4;
export const PARTY_MAX_MESSAGE_BYTES = 16 * 1024;
/** Token bucket per socket. An encounter owner sends ~45 messages/s (world 20 Hz, state 20 Hz, hits and splats). */
export const PARTY_RATE_PER_SECOND = 100;
export const PARTY_RATE_BURST = 200;
/** A party created over HTTP must see its first player within this window, or the code is released. */
export const UNCLAIMED_PARTY_MS = 60_000;
/** Sockets allowed beyond the player cap, for clients that have not said hello yet. */
export const PENDING_SLACK = 2;
export const PARTY_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PARTY_CODE_LENGTH = 6;
export const partyCodeSchema = z
  .string()
  .length(PARTY_CODE_LENGTH)
  .regex(new RegExp(`^[${PARTY_CODE_ALPHABET}]+$`));

const id = z.string().min(1).max(64);
const version = z.string().min(1).max(64);
/** '' (no encounter) or "<biome>|<monster>", as the game builds it. */
export const arenaKey = z.string().max(100).regex(/^(|\d{1,2}\|.+)$/);
const epoch = id;

/** Same rule as the game's normalizePlayerName: 1–20 characters after trimming, no control or bidi characters. */
export function cleanName(v: unknown): string {
  if (typeof v !== "string") return "";
  const n = v.trim();
  return n.length >= 1 && n.length <= 20 && !/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/.test(n) ? n : "";
}

/** Slot -> item name or null. Item names are checked by the receiving clients against the game's catalog. */
const appearance = z
  .record(z.string().max(32), z.string().max(64).nullable())
  .refine((a) => Object.keys(a).length <= 32, "too many appearance slots");
export type Appearance = z.infer<typeof appearance>;

export const NPC_ID = /^npc:[0-9a-f-]{36}:\d+$/;

const offer = z.strictObject({
  items: z.array(z.strictObject({ name: z.string().min(1).max(100), qty: z.number().int().min(1).max(1_000_000_000) })).max(28),
  gold: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  free: z.number().int().min(0).max(28),
});

/** Why a raid ended; clients turn the code into text. */
export const raidEndReason = z.enum(["cancelled", "complete", "failed", "abandoned", "died", "disconnected"]);
export type RaidEndReason = z.infer<typeof raidEndReason>;

const arenaBase = { key: arenaKey, epoch };

export const partyClientMessage = z.discriminatedUnion("t", [
  z.strictObject({ t: z.literal("hello"), protocol: z.literal(PARTY_PROTOCOL), version, name: z.string().max(64), appearance }),
  z.strictObject({ t: z.literal("appearance"), appearance }),
  // Relayed messages keep their game fields (looseObject); the room reads only what it routes on.
  z.looseObject({ t: z.literal("state"), biome: z.number().int().min(0).max(99), health: z.number().min(0) }),
  z.looseObject({ t: z.literal("damage-splat"), biome: z.number().int().min(0).max(99) }),
  z.looseObject({ t: z.literal("heal-splat"), biome: z.number().int().min(0).max(99) }),
  z.strictObject({
    t: z.literal("trade"),
    op: z.enum(["request", "join", "offer", "accept", "ready", "cancel"]),
    id,
    to: id.optional(),
    offer: offer.optional(),
    rev: z.number().int().min(0).max(1_000_000_000).optional(),
    ok: z.boolean().optional(),
  }),
  z.strictObject({ t: z.literal("arena-enter"), key: arenaKey, raid: z.boolean().optional(), prepare: z.boolean().optional() }),
  z.looseObject({
    t: z.literal("arena-world"),
    ...arenaBase,
    seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    enemies: z.array(z.looseObject({ mpId: z.string().max(64), mpCredit: z.array(z.unknown()).max(16).optional() })).max(24),
  }),
  z.looseObject({ t: z.literal("arena-hit"), ...arenaBase, enemy: z.string().max(64) }),
  z.looseObject({
    t: z.literal("arena-kill"),
    ...arenaBase,
    enemy: z.looseObject({ mpId: z.string().max(64), boss: z.boolean().optional() }),
    eligible: z.array(id).max(PARTY_MAX_PLAYERS),
  }),
  z.looseObject({ t: z.literal("arena-unique"), ...arenaBase, id, enemy: z.string().max(64) }),
  z.looseObject({ t: z.literal("arena-impact"), ...arenaBase }),
  z.looseObject({ t: z.literal("arena-special-end"), ...arenaBase }),
  z.looseObject({ t: z.literal("arena-splats"), ...arenaBase }),
  z.strictObject({ t: z.literal("arena-death"), ...arenaBase }),
  z.strictObject({ t: z.literal("arena-raid-start") }),
  z.strictObject({ t: z.literal("arena-abort"), reason: raidEndReason }),
]);
export type PartyClientMessage = z.infer<typeof partyClientMessage>;
export type Msg<T extends PartyClientMessage["t"]> = Extract<PartyClientMessage, { t: T }>;

export type PartyErrorCode = "version" | "full" | "closed" | "bad-message" | "rate" | "name";

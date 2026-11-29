import { z } from "zod";

/**
 * Signaling protocol v1. Game-agnostic: nothing here knows what a game is beyond its id and version.
 *
 * Closing: a host that closes its socket with code 1000 ends the room ("host-closed"). Any other
 * close starts the host's reconnect grace. Guests may close however they like.
 */

export const PROTOCOL_VERSION = 1;
export const MAX_MESSAGE_BYTES = 16 * 1024;
/** Hard cap on players in a room, host included. */
export const MAX_PLAYERS = 8;
export const HOST_GRACE_MS = 15_000;
/** A room created over HTTP must see its host within this window, or the code is released. */
export const UNCLAIMED_ROOM_MS = 60_000;
export const ROOM_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const ROOM_CODE_LENGTH = 6;
/** Token bucket per socket: ~20 messages/s sustained, with room for an ICE candidate burst. */
export const RATE_PER_SECOND = 20;
export const RATE_BURST = 40;

const gameId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,31}$/, "lowercase letters, digits and dashes, max 32");
const version = z.string().min(1).max(64);
const peerId = z.string().min(1).max(32);

export const roomCodeSchema = z
  .string()
  .length(ROOM_CODE_LENGTH)
  .regex(new RegExp(`^[${ROOM_CODE_ALPHABET}]+$`));

export const createRoomBody = z.strictObject({
  gameId,
  version,
  /** Players including the host. Defaults to MAX_PLAYERS. */
  maxPlayers: z.number().int().min(2).max(MAX_PLAYERS).optional(),
});
export type CreateRoomBody = z.infer<typeof createRoomBody>;

export const wsQuery = z.object({ gameId });

const sdp = z.strictObject({
  type: z.enum(["offer", "answer", "pranswer", "rollback"]),
  sdp: z.string().max(MAX_MESSAGE_BYTES).optional(),
});

const candidate = z.strictObject({
  candidate: z.string().max(2048),
  sdpMid: z.string().max(64).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(1024).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
});

const signalData = z
  .strictObject({ sdp: sdp.optional(), candidate: candidate.optional() })
  .refine((d) => d.sdp !== undefined || d.candidate !== undefined, "signal needs sdp or candidate");

export const helloMessage = z.strictObject({
  t: z.literal("hello"),
  protocol: z.literal(PROTOCOL_VERSION),
  gameId,
  version,
  role: z.enum(["host", "guest"]),
  resumeToken: z.string().min(1).max(64).optional(),
});

/** Any client-supplied `from` is accepted by the parser and then discarded: the room stamps the real sender. */
export const signalMessage = z.object({
  t: z.literal("signal"),
  to: peerId,
  data: signalData,
});

export const clientMessage = z.discriminatedUnion("t", [helloMessage, signalMessage]);
export type ClientMessage = z.infer<typeof clientMessage>;
export type HelloMessage = z.infer<typeof helloMessage>;
export type SignalData = z.infer<typeof signalData>;

export type IceServer = { urls: string | string[]; username?: string; credential?: string };

export type ErrorCode = "version" | "game" | "full" | "closed" | "bad-message" | "rate";

export type ServerMessage =
  | {
      t: "welcome";
      you: string;
      hostId: string;
      peers: string[];
      iceServers: IceServer[];
      /** False when the TURN relay could not be configured; direct connections still work. */
      turnAvailable: boolean;
      /** Only the host's token is honored on reconnect; guests rejoin as a new peer. */
      resumeToken: string;
    }
  | { t: "peer-joined"; peerId: string }
  | { t: "peer-left"; peerId: string }
  | { t: "signal"; from: string; data: SignalData }
  | { t: "host-reconnecting"; until: number }
  | { t: "host-back" }
  | { t: "room-closed"; reason: "host-left" | "host-closed" }
  | { t: "error"; code: ErrorCode; message: string };

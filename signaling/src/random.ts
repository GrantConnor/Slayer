import { ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH } from "./protocol";

/** Unbiased pick of `length` characters from `alphabet` using rejection sampling. */
export function randomString(alphabet: string, length: number): string {
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    const bytes = crypto.getRandomValues(new Uint8Array(length * 2));
    for (const b of bytes) {
      if (b < limit && out.length < length) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

export const newRoomCode = (): string => randomString(ROOM_CODE_ALPHABET, ROOM_CODE_LENGTH);
export const newPeerId = (): string => randomString("abcdefghijkmnpqrstuvwxyz23456789", 10);
export const newToken = (): string => randomString("0123456789abcdef", 32);

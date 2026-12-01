import { PARTY_CODE_ALPHABET, PARTY_CODE_LENGTH } from "./party-protocol";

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

export const newPartyCode = (): string => randomString(PARTY_CODE_ALPHABET, PARTY_CODE_LENGTH);
export const newPeerId = (): string => randomString("abcdefghijkmnpqrstuvwxyz23456789", 10);

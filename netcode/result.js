/**
 * @typedef {{ code: string, message: string }} NetError
 */
/**
 * @template T
 * @typedef {{ ok: true, data: T } | { ok: false, error: NetError }} Result
 */

/**
 * @template T
 * @param {T} data
 * @returns {{ ok: true, data: T }}
 */
export const ok = (data) => ({ ok: true, data });

/**
 * @param {string} code
 * @param {string} message
 * @returns {{ ok: false, error: NetError }}
 */
export const err = (code, message) => ({ ok: false, error: { code, message } });

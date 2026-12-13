/**
 * Chameleon `v` cookie handling for the ledger requests.
 *
 * ## What the token actually is
 *
 * The live `v` value is a 72-character base64url string that decodes to
 * 54 bytes:
 *
 *   `[ 0x04 ][ 52-byte payload ][ 1-byte seed ]`
 *
 * The seed's low bit selects a masking phase: one byte out of every two in the
 * payload is masked, and the masked positions decode to zero (the vendor VM
 * computes `(x & 255) ^ x`, which is always 0). The field widths are
 * `[4,4,4,4,1,1,1,3,2,2,2,2,2,2,2,4,2,1,4,4,1]`, summing to the 52-byte payload.
 *
 * ## Why this module does not decode fields or rewrite the timestamp
 *
 * Only the unmasked half of the payload carries data, so a 4-byte field retains
 * just 2 usable bytes and its 32-bit value cannot be reconstructed client-side.
 * Verified against a live token captured 2026-12-10 (`seed = 185`): the server
 * timestamp field occupies payload bytes 4..7, of which only bytes 5 and 7
 * survive, and the two-byte fragment `26,128` does not recover the gateway's
 * `1796910600`. Field values are therefore **not readable** from the token.
 *
 * They are also **not writable**. With a token captured moments earlier and the
 * client IP outside any rate-limit window:
 *
 *   | request                       | result                |
 *   | ----------------------------- | --------------------- |
 *   | `v` unchanged                 | `200`                 |
 *   | `v` with a single bit flipped | `403 Nginx forbidden` |
 *
 * A one-bit change anywhere is rejected, so the gateway verifies a server-side
 * signature the browser never receives. Any client rewrite would destroy the
 * signature and turn a usable credential into a rejected one. An earlier
 * revision assumed a 60-character, 45-byte, marker-`0x03` layout and patched
 * `payload[8]`/`payload[40]`; that layout no longer exists and the patch never
 * applied.
 *
 * This module consequently performs **no mutation**. It recognises the current
 * frame shape so callers can distinguish a stale credential from an unknown
 * one, and it leaves every byte of the caller's Cookie untouched.
 */

/** Decoded length of the current token: 1 marker + 52 payload + 1 seed. */
const TOKEN_BYTES = 54
/** base64url length of {@link TOKEN_BYTES} with no padding. */
const TOKEN_CHARS = 72
/** Leading marker byte of the current format. */
const MARKER = 0x04
/** Field widths, in payload order; the sum is the 52-byte payload. */
const FIELD_WIDTHS = [4, 4, 4, 4, 1, 1, 1, 3, 2, 2, 2, 2, 2, 2, 2, 4, 2, 1, 4, 4, 1] as const

/** The result of recognising a `v` value. */
export type VTokenInspection =
  /** A well-formed current-format frame; `seed` selects the masking phase. */
  | { readonly recognised: true; readonly seed: number }
  /** Not a current-format token; callers must leave the value untouched. */
  | { readonly recognised: false }

/** Payload length, i.e. `TOKEN_BYTES - 2`. */
const PAYLOAD_BYTES = FIELD_WIDTHS.reduce((total, width) => total + width, 0)

/**
 * Recognise a `v` value and read its masking seed, without modifying it.
 *
 * The seed is the only field that survives decoding intact: it is stored
 * unmasked in the trailing byte, and it is what determines which payload
 * positions carry data.
 *
 * @param token - the raw `v` cookie value, without the `v=` prefix.
 * @returns `{ recognised: true, seed }`, or `{ recognised: false }`.
 */
export function inspectVToken(token: string): VTokenInspection {
  if (token.length !== TOKEN_CHARS || !/^[A-Za-z0-9_-]+$/.test(token)) return { recognised: false }
  let bytes: Buffer
  try {
    bytes = Buffer.from(token, 'base64url')
  } catch {
    return { recognised: false }
  }
  if (bytes.length !== TOKEN_BYTES || bytes[0] !== MARKER) return { recognised: false }
  if (PAYLOAD_BYTES !== TOKEN_BYTES - 2) return { recognised: false }
  return { recognised: true, seed: bytes[TOKEN_BYTES - 1]! }
}

/**
 * Read the `v` value out of a Cookie header, or `undefined` when absent.
 * A duplicated `v` is treated as absent: the gateway rejects it and the caller
 * must not try to repair it.
 */
export function readVToken(cookie: string): string | undefined {
  const matches = [...cookie.matchAll(/(?:^|;\s*)v=([^;]*)/g)]
  if (matches.length !== 1) return undefined
  return matches[0]![1]!
}

/**
 * Pass the caller's request through unchanged.
 *
 * The token cannot be refreshed client-side (see the module comment), so this
 * exists only to keep the single choke point through which ledger requests pass.
 * It is intentionally side-effect free and never rewrites the Cookie.
 */
export function refreshLedgerRequest(url: string, init: RequestInit): RequestInit {
  let target: URL
  try { target = new URL(url) } catch { return init }
  if (target.origin !== 'https://tzzb.10jqka.com.cn'
    || !target.pathname.startsWith('/caishen_httpserver/tzzb/caishen_fund/')
    || init.method?.toUpperCase() !== 'POST') return init
  return init
}

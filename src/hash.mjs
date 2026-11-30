/**
 * Deterministic SHA-256 hashing over exact raw bytes.
 * Uses WebCrypto (globalThis.crypto.subtle), which runs identically in
 * Chrome MV3 Extension Service Workers and Node.js 20+.
 */

export function toUint8Array(input) {
  if (input === null || input === undefined) {
    return null;
  }
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError("Artifact bytes must be Uint8Array, ArrayBuffer, or ArrayBufferView");
}

export async function computeSha256Hex(bytes) {
  const u8 = toUint8Array(bytes);
  if (u8 === null) {
    throw new TypeError("Cannot hash null or undefined bytes");
  }
  const digest = await globalThis.crypto.subtle.digest("SHA-256", u8);
  const view = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < view.length; i++) {
    hex += view[i].toString(16).padStart(2, "0");
  }
  return hex;
}

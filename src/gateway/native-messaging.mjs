/**
 * Chrome Native Messaging framing protocol (4-byte unsigned LE length prefix + UTF-8 JSON).
 * Reference: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
 *
 * Chrome imposes a 1 MB (1,048,576 byte) limit on messages sent from a native host to an extension.
 */

export const MAX_NATIVE_MESSAGE_BYTES = 1024 * 1024;

export function encodeNativeMessage(message) {
  const json = JSON.stringify(message);
  const payload = Buffer.from(json, "utf8");
  if (payload.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new RangeError(
      `Native message payload (${payload.length} bytes) exceeds Chrome 1 MB limit (${MAX_NATIVE_MESSAGE_BYTES} bytes)`
    );
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

export class NativeMessageDecoder {
  constructor(onMessage, onError) {
    this._buffer = Buffer.alloc(0);
    this._onMessage = onMessage;
    this._onError = onError || ((err) => { throw err; });
  }

  push(chunk) {
    if (!Buffer.isBuffer(chunk)) {
      chunk = Buffer.from(chunk);
    }
    this._buffer = Buffer.concat([this._buffer, chunk]);

    while (this._buffer.length >= 4) {
      const length = this._buffer.readUInt32LE(0);
      if (length === 0 || length > MAX_NATIVE_MESSAGE_BYTES * 64) {
        this._buffer = Buffer.alloc(0);
        this._onError(new RangeError(`Invalid native message length: ${length}`));
        return;
      }
      if (this._buffer.length < 4 + length) {
        return;
      }
      const payloadBuf = this._buffer.subarray(4, 4 + length);
      this._buffer = this._buffer.subarray(4 + length);
      try {
        const parsed = JSON.parse(payloadBuf.toString("utf8"));
        this._onMessage(parsed);
      } catch (err) {
        this._onError(err);
        return;
      }
    }
  }
}

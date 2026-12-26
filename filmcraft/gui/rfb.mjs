// GENERATED from craft-common/gui/rfb.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// Reads the client side of an RFB (VNC) connection: drops everything a person who may only watch must not send, and
// tells about input. The page sends everything, this is the only fence. It adds one message of its own, see SIZE_ENCODINGS.

const KEY_EVENT = 4;
const POINTER_EVENT = 5;
const CLIENT_CUT_TEXT = 6;
const SET_DESKTOP_SIZE = 251;
const QEMU_EVENT = 255;
const MAX_MESSAGE = 16 * 1024 * 1024;

// ProtocolVersion, the chosen security type (None) and ClientInit come before the first message.
const HANDSHAKE = [12, 1, 1];
// SetEncodings with raw, DesktopSize and ExtendedDesktopSize. Xvnc closes a connection that has not said yet that it can
// follow a new size when somebody else changes it. A browser says so one round trip after ClientInit, so this goes with
// ClientInit; the browser's own list replaces it.
export const SIZE_ENCODINGS = Buffer.from([2, 0, 0, 3, 0, 0, 0, 0, 0xff, 0xff, 0xff, 0x21, 0xff, 0xff, 0xfe, 0xcc]);

// Length of the message at the start of `buf`; 0 = its length field has not arrived yet, null = unknown message.
function messageLength(buf) {
  const need = (n, length) => (buf.length < n ? 0 : length());
  switch (buf[0]) {
    case 0: return 20; // SetPixelFormat
    case 2: return need(4, () => 4 + 4 * buf.readUInt16BE(2)); // SetEncodings
    case 3: return 10; // FramebufferUpdateRequest
    case KEY_EVENT: return 8;
    case POINTER_EVENT: return 6;
    case CLIENT_CUT_TEXT: return need(8, () => 8 + Math.abs(buf.readInt32BE(4))); // negative = extended clipboard
    case 150: return 10; // EnableContinuousUpdates
    case 248: return need(9, () => 9 + buf[8]); // ClientFence
    case SET_DESKTOP_SIZE: return need(8, () => 8 + 16 * buf[6]);
    case QEMU_EVENT: return need(2, () => (buf[1] === 0 ? 12 : null)); // QEMU extended key event
    default: return null;
  }
}

const INPUT = new Set([KEY_EVENT, POINTER_EVENT, CLIENT_CUT_TEXT, SET_DESKTOP_SIZE, QEMU_EVENT]);

export class InputFilter {
  #readOnly;
  #onInput;
  #handshake = [...HANDSHAKE];
  #rest = Buffer.alloc(0);

  constructor({ readOnly, onInput }) {
    this.#readOnly = readOnly;
    this.#onInput = onInput;
  }

  /** The bytes of `chunk` (and of what an earlier chunk left incomplete) to pass to the server; throws on an unknown message. */
  push(chunk) {
    let buf = this.#rest.length ? Buffer.concat([this.#rest, chunk]) : chunk;
    const out = [];
    while (buf.length) {
      const length = this.#handshake.length ? this.#handshake[0] : messageLength(buf);
      if (length === null || length > MAX_MESSAGE) throw new Error(`refused client message ${buf[0]}`);
      if (length === 0 || buf.length < length) break;
      const message = buf.subarray(0, length);
      buf = buf.subarray(length);
      if (this.#handshake.length) {
        this.#handshake.shift();
        if (!this.#handshake.length) {
          out.push(message, SIZE_ENCODINGS);
          continue;
        }
      } else if (INPUT.has(message[0])) {
        if (this.#readOnly) continue;
        // Moving the mouse without a button is not work; the clipboard and the desktop size follow the browser by themselves.
        if (message[0] === POINTER_EVENT ? message[1] !== 0 : message[0] === KEY_EVENT || message[0] === QEMU_EVENT) this.#onInput();
      }
      out.push(message);
    }
    this.#rest = Buffer.from(buf);
    return Buffer.concat(out);
  }
}

// A NIIMBOT B21 Pro made of JavaScript, for tests and for trying the plugin without a printer. It gives a Bluetooth device
// and a serial port with the interface of the browser's own, so the real client of niimbluelib talks to it. The server
// hands this file out only with NIIMBOT_SIMULATOR=1.
//
// The answers to the connection come from the dump of a B21 Pro with firmware 3.13 in the tests of niimbluelib
// (src/test/dumps.ts, MIT, MultiMote) with another serial number and address; those to printing follow its packet parsers.

const CONNECT_ANSWERS = {
  "c1 01": "c2 03",
  "a5 01": "b5 30 30 07 d0 00 64 00 00 00 0f 01 03 02 03 f5 00",
  "40 08": "48 03 11",
  "40 0b": "4b 53 49 4d 55 4c 41 54 4f 52 31",
  "40 0d": "4d 00 00 00 00 00 01",
  "40 0a": "4a 02",
  "40 07": "47 03",
  "40 03": "43 01",
  "dc 03": "de 03 01 03 0d 02 40 03 02 01 00",
  "dc 04": "d9 1d c7 02 4d 00 00 01 00 00",
  "59 01": "69 00 46 03 0b 01 00 3c 02 94 01 d8 01 90 00 00 00 00 00",
};
const NOT_SUPPORTED = [0x00, 1];
const COVER_OPEN = [0xdb, 1];
const COMMAND = { START: 0x01, SIZE: 0x13, DENSITY: 0x21, PAPER: 0x23, INDEXED_ROW: 0x83, EMPTY_ROW: 0x84, ROW: 0x85, STATUS: 0xa3, PAGE_END: 0xe3, END: 0xf3 };
const COPY_MS = 300;

const u16 = (data, at) => (data[at] << 8) | data[at + 1];
const parseHex = (text) => text.split(" ").map((byte) => parseInt(byte, 16));

function packet([command, ...data]) {
  const checksum = data.reduce((sum, byte) => sum ^ byte, command ^ data.length);
  return new Uint8Array([0x55, 0x55, command, data.length, ...data, checksum, 0xaa, 0xaa]);
}

export class Simulator extends EventTarget {
  /** `answers` replace those to the connection, to act as another model. */
  constructor(answers) {
    super();
    this.answers = { ...CONNECT_ANSWERS, ...answers };
    this.pages = []; // every copy that came out: { width, height, black: Uint8Array }
    this.density = null;
    /** What goes wrong in the next print: "cover-open", "drop-while-sending", "drop-while-printing" or null. */
    this.fault = null;
    this.link = null; // { receive(bytes), drop() } of the connected client
    this.done = 0; // copies of this job
    this.deaf = false; // a B21 Pro on Bluetooth ignores the first packet after some commands
  }

  /** Bytes of the client; every write is one packet, the first one with a leading 0x03. */
  write(bytes) {
    const start = bytes[0] === 0x03 ? 1 : 0;
    const command = bytes[start + 2];
    const data = bytes.subarray(start + 4, start + 4 + bytes[start + 3]);
    if (this.deaf) {
      this.deaf = false;
      return;
    }
    const answer = this.answer(command, data);
    const { link } = this;
    if (answer) setTimeout(() => this.link === link && link?.receive(packet(answer)), 1);
  }

  answer(command, data) {
    switch (command) {
      case COMMAND.PAPER:
        return [0x33, 1];
      case COMMAND.DENSITY:
        this.density = data[0];
        return [0x31, 1];
      case COMMAND.START:
        if (this.fault === "cover-open") {
          this.fault = null;
          return COVER_OPEN;
        }
        this.done = 0;
        this.deaf = true;
        return [0x02, 1];
      case COMMAND.SIZE:
        this.page = { height: u16(data, 0), width: u16(data, 2), black: new Uint8Array(u16(data, 0) * u16(data, 2)) };
        this.copies = u16(data, 4);
        return [0x14, 1];
      case COMMAND.ROW:
        this.rows(u16(data, 0), data[5], (x) => data[6 + (x >> 3)] & (0x80 >> (x & 7)));
        return this.dropAt("drop-while-sending");
      case COMMAND.INDEXED_ROW: {
        const columns = new Set();
        for (let i = 6; i < data.length; i += 2) columns.add(u16(data, i));
        return this.rows(u16(data, 0), data[5], (x) => columns.has(x));
      }
      case COMMAND.EMPTY_ROW:
        return null;
      case COMMAND.PAGE_END:
        this.feed();
        return [0xe4, 1];
      case COMMAND.STATUS:
        return [0xb3, this.done >> 8, this.done & 0xff, 100, 100, 0, 0, 0, 0, 0, 0];
      case COMMAND.END:
        this.deaf = true;
        return [0xf4, 1];
      default: {
        const known = this.answers[[command, data[0]].map((byte) => byte.toString(16).padStart(2, "0")).join(" ")];
        return known ? parseHex(known) : NOT_SUPPORTED;
      }
    }
  }

  rows(first, repeat, isBlack) {
    const { width, black } = this.page;
    for (let y = first; y < first + repeat; y++) for (let x = 0; x < width; x++) if (isBlack(x)) black[y * width + x] = 1;
    return null;
  }

  // The page is in its memory: it comes out also when the connection breaks meanwhile, as on a real printer.
  feed() {
    const { page, copies } = this;
    const next = () => {
      this.pages.push(page);
      this.done++;
      this.dispatchEvent(new Event("printed"));
      this.dropAt("drop-while-printing");
      if (this.done < copies) setTimeout(next, COPY_MS);
    };
    setTimeout(next, COPY_MS);
  }

  dropAt(moment) {
    if (this.fault === moment) {
      this.fault = null;
      this.drop();
    }
    return null;
  }

  /** Breaks the connection, like a printer that was turned off or went out of reach. */
  drop() {
    const { link } = this;
    this.link = null;
    link?.drop();
  }

  bluetoothDevice() {
    const device = new EventTarget();
    const characteristic = Object.assign(new EventTarget(), {
      uuid: "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f",
      properties: { notify: true, writeWithoutResponse: true },
      startNotifications: async () => {},
      writeValueWithoutResponse: async (buffer) => {
        if (!device.gatt.connected) throw new DOMException("GATT Server is disconnected.", "NetworkError");
        this.write(new Uint8Array(buffer));
      },
    });
    const gone = () => {
      device.gatt.connected = false;
      device.dispatchEvent(new Event("gattserverdisconnected"));
    };
    device.name = "B21_Pro-SIMULATOR";
    device.gatt = {
      connected: false,
      connect: async () => {
        device.gatt.connected = true;
        this.link = {
          receive: (bytes) => {
            characteristic.value = new DataView(bytes.buffer);
            characteristic.dispatchEvent(new Event("characteristicvaluechanged"));
          },
          drop: gone,
        };
        return device.gatt;
      },
      disconnect: () => this.drop(),
      getPrimaryServices: async () => [{ uuid: "e7810a71-73ae-499d-8c15-faa9aef0c3f2", getCharacteristics: async () => [characteristic] }],
    };
    return device;
  }

  serialPort() {
    const port = new EventTarget();
    let incoming;
    port.getInfo = () => ({ usbVendorId: 0x3513, usbProductId: 0x0002 });
    port.open = async () => {
      port.readable = new ReadableStream({ start: (controller) => (incoming = controller) });
      port.writable = new WritableStream({
        write: (bytes) => {
          if (!this.link) throw new DOMException("The device has been lost.", "NetworkError");
          this.write(bytes);
        },
      });
      this.link = {
        receive: (bytes) => incoming.enqueue(bytes),
        drop: () => {
          incoming.error(new DOMException("The device has been lost.", "NetworkError"));
          port.dispatchEvent(new Event("disconnect"));
        },
      };
    };
    port.close = async () => {
      this.link = null;
    };
    return port;
  }
}

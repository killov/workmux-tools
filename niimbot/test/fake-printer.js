// A simulated NIIMBOT B21 Pro behind navigator.bluetooth and navigator.serial, put into the page before its own scripts.
// It answers the packets of niimbluelib as its source describes the model, so the real client of the library runs
// against it. It says nothing about how a real printer behaves.

(() => {
  const HEAD_PX = 591;
  const COPY_POLLS = 2; // questions about the status it takes to print one copy

  class FakePrinter {
    starts = []; // one per PrintStart: { copies, density, labelType, rows, cols, dots, ended }
    fail = null; // { at: "start" | "data" | "status", how: "drop" | "stall" }
    lidClosed = true;
    paper = true;
    onDrop = () => {};
    onAnswer = () => {};
    #rest = [];
    #settings = {};
    #skip = 0;
    #polls = 0;

    get job() {
      return this.starts.at(-1);
    }

    connected(onAnswer, onDrop) {
      Object.assign(this, { onAnswer, onDrop });
      this.#rest = [];
      this.#skip = 0;
    }

    receive(bytes) {
      this.#rest.push(...bytes);
      for (;;) {
        while (this.#rest.length && this.#rest[0] !== 0x55) this.#rest.shift(); // Connect comes with a 3 in front
        const size = this.#rest[3] + 7;
        if (this.#rest.length < 5 || this.#rest.length < size) return;
        const packet = this.#rest.splice(0, size);
        this.#handle(packet[2], packet.slice(4, -3));
      }
    }

    #answer(command, data) {
      const checksum = data.reduce((sum, byte) => sum ^ byte, command ^ data.length);
      setTimeout(() => this.onAnswer(new Uint8Array([0x55, 0x55, command, data.length, ...data, checksum, 0xaa, 0xaa])));
    }

    /** True when the failure asked for happens here. */
    #fails(at) {
      if (this.fail?.at !== at) return false;
      if (this.fail.how === "drop") {
        this.fail = null;
        this.onDrop();
      }
      return true;
    }

    #dots(pos, repeat, columns) {
      for (let row = pos; row < pos + repeat; row++) for (const column of columns) this.job.dots.push(row * 1000 + column);
    }

    #handle(command, data) {
      // The B21 Pro does not answer the first packet after PrintStart and after PrintEnd.
      if (this.#skip) return void this.#skip--;
      const u16 = (at) => data[at] * 256 + data[at + 1];
      const ANSWERS = {
        193: () => [194, [3]],
        165: () => [181, [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 4]],
        64: () => ({ 7: [71, [1]], 8: [72, [3, 17]], 10: [74, [4]], 11: [75, [...new TextEncoder().encode("FAKE00001")]], 13: [77, [1, 2, 3, 4, 5, 6]] })[data[0]],
        88: () => [104, [2, data[1], 1]],
        220: () => {
          if (data[0] === 3) return [223, [3, 1, 3, 6, HEAD_PX >> 8, HEAD_PX & 255, 3, 0, 1, 0]];
          if (data[0] === 4) return [217, [0, 0, 4, 25, this.lidClosed ? 0 : 1, this.paper ? 0 : 1, 1, 0, 0]];
          return [221, [0, 0, 0, 0, 0, 0, 0, 0, 0, this.lidClosed ? 0 : 1, 4, this.paper ? 0 : 1, 1]];
        },
        26: () => [27, [0]],
        28: () => [29, [0]],
        89: () => [105, [0, 35, 1, 134, 1, 0, 30, 1, 74, 2, 79, 1, 244, 0, 0, 0, 0, 0]],
        35: () => ((this.#settings.labelType = data[0]), [51, [1]]),
        33: () => ((this.#settings.density = data[0]), [49, [1]]),
        1: () => {
          this.starts.push({ copies: u16(0), ...this.#settings, dots: [], ended: false });
          this.#polls = 0;
          this.#skip = 1;
          if (this.#fails("start")) return null;
          return [2, [1]];
        },
        19: () => (Object.assign(this.job, { rows: u16(0), cols: u16(2), quantity: u16(4) }), [20, [1]]),
        133: () => {
          if (this.#fails("data")) return null;
          const columns = data.slice(6).flatMap((byte, i) => [...Array(8).keys()].filter((bit) => byte & (128 >> bit)).map((bit) => i * 8 + bit));
          return void this.#dots(u16(0), data[5], columns);
        },
        131: () => void this.#dots(u16(0), data[5], data.slice(6).reduce((all, byte, i) => (i % 2 ? [...all, data[6 + i - 1] * 256 + byte] : all), [])),
        132: () => {},
        227: () => [228, [1]],
        163: () => {
          if (this.fail?.at !== "status" || this.fail.how !== "stall") this.#polls++;
          const page = Math.min(this.job.copies, Math.floor(this.#polls / COPY_POLLS));
          if (page > 0 && this.#fails("status")) return null;
          return [179, [page >> 8, page & 255, page === this.job.copies ? 100 : 50, 0]];
        },
        243: () => {
          if (this.job) this.job.ended = true;
          this.#skip = 1;
          return [244, [1]];
        },
      };
      const answer = ANSWERS[command]?.();
      if (answer) this.#answer(...answer);
    }
  }

  const printer = new FakePrinter();
  window.fakePrinter = printer;

  // As the browser: only from a click.
  function requireClick() {
    if (!navigator.userActivation.isActive) throw new DOMException("Must be handling a user gesture to show a permission request.", "SecurityError");
    if (printer.refuse) throw new DOMException(...printer.refuse);
  }

  class Characteristic extends EventTarget {
    uuid = "bef8d6c9-9c21-4c9e-b632-bd58c1009f9f";
    properties = { notify: true, writeWithoutResponse: true };
    async startNotifications() {}
    async writeValueWithoutResponse(buffer) {
      if (!device.gatt.connected) throw new DOMException("GATT Server is disconnected.", "NetworkError");
      printer.receive(new Uint8Array(buffer));
    }
  }
  const characteristic = new Characteristic();
  const device = Object.assign(new EventTarget(), {
    name: "B21_Pro-FAKE",
    gatt: {
      connected: false,
      async connect() {
        this.connected = true;
        const answer = (bytes) => {
          if (!this.connected) return;
          characteristic.value = new DataView(bytes.buffer);
          characteristic.dispatchEvent(new Event("characteristicvaluechanged"));
        };
        printer.connected(answer, () => this.disconnect());
        return this;
      },
      disconnect() {
        if (!this.connected) return;
        this.connected = false;
        device.dispatchEvent(new Event("gattserverdisconnected"));
      },
      getPrimaryServices: async () => [{ uuid: "e7810a71-73ae-499d-8c15-faa9aef0c3f2", getCharacteristics: async () => [characteristic] }],
    },
  });
  Object.defineProperty(navigator, "bluetooth", {
    configurable: true,
    value: {
      async requestDevice() {
        requireClick();
        return device;
      },
    },
  });

  class Port extends EventTarget {
    getInfo = () => ({ usbVendorId: 0x3513, usbProductId: 2 });
    async open() {
      let input;
      this.readable = new ReadableStream({ start: (controller) => (input = controller) });
      this.writable = new WritableStream({ write: (bytes) => printer.receive(bytes) });
      printer.connected((bytes) => input.enqueue(bytes), () => this.dispatchEvent(new Event("disconnect")));
    }
    async close() {}
  }
  Object.defineProperty(navigator, "serial", {
    configurable: true,
    value: {
      async requestPort() {
        requireClick();
        return new Port();
      },
    },
  });
})();

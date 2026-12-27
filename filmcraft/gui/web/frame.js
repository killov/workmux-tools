// GENERATED from craft-common/gui/web/frame.js by craft-common/sync.mjs — do not edit, run the sync instead.
// Runs in the frame of the version in the browser, before the application's own scripts.
//
//   - Media are File objects that read their bytes from the machine piece by piece (workmuxFile).
//   - Files the person picks or drops go to the page around, which puts them into /work first.
//   - The page around hears when the person does something.
//   - The application gets no storage of its own: it would copy the media there and mix the projects of several windows.

(() => {
  const PART = 4 * 1024 * 1024;
  const NARROW_RATIO = 2;
  const tell = (message) => parent.postMessage(message, location.origin);

  Object.defineProperty(navigator, "storage", { value: {} });
  // On a narrow screen the page around shows the frame scaled down. The full density of a phone would then only cost
  // memory and time; the application takes the size of its picture from this ratio when it cannot ask for pixels.
  if (parent.workmuxNarrow) {
    Object.defineProperty(window, "devicePixelRatio", { value: Math.min(devicePixelRatio, NARROW_RATIO) });
    delete ResizeObserverEntry.prototype.devicePixelContentBoxSize;
  }

  window.workmuxFile = (name, size, url) => {
    const file = new File([], name);
    const read = async (from, to) => {
      if (to <= from) return new ArrayBuffer(0);
      const res = await fetch(`${url}?offset=${from}&length=${to - from}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.arrayBuffer();
    };
    const whole = async () => {
      const bytes = new Uint8Array(size);
      for (let at = 0; at < size; at += PART) bytes.set(new Uint8Array(await read(at, Math.min(at + PART, size))), at);
      return bytes.buffer;
    };
    Object.defineProperties(file, {
      size: { value: size },
      slice: { value: (from = 0, to = size) => ({ size: to - from, arrayBuffer: () => read(from, to) }) },
      arrayBuffer: { value: whole },
    });
    return file;
  };

  const { click } = HTMLElement.prototype;
  const pick = (multiple) => {
    const input = Object.assign(document.createElement("input"), { type: "file", multiple });
    input.onchange = () => tell({ type: "workmux:files", files: [...input.files] });
    click.call(input);
  };
  // An application that opens files through a field of its own never hears of the choice.
  HTMLInputElement.prototype.click = function () {
    if (this.type === "file") pick(this.multiple);
    else click.call(this);
  };
  // The application takes the rejection for a cancelled dialog.
  window.showOpenFilePicker = ({ multiple = false } = {}) => {
    pick(multiple);
    return Promise.reject(new DOMException("The files are added by the page around", "AbortError"));
  };
  window.addEventListener("dragover", (event) => event.preventDefault(), true);
  window.addEventListener(
    "drop",
    (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if (event.dataTransfer?.files.length) tell({ type: "workmux:files", files: [...event.dataTransfer.files] });
    },
    true,
  );

  for (const type of ["pointerdown", "pointerup", "keydown", "wheel", "touchend", "paste"]) window.addEventListener(type, () => tell({ type: "workmux:input" }), { capture: true, passive: true });
})();

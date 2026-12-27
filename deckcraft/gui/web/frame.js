// GENERATED from craft-common/gui/web/frame.js by craft-common/sync.mjs — do not edit, run the sync instead.
// Runs in the frame of the version in the browser, before the application's own scripts.
//
//   - Media are File objects that read their bytes from the machine piece by piece (workmuxFile).
//   - Files the person picks or drops go to the page around, which puts them into /work first. An application that keeps
//     pictures inside its project takes them itself (`gui.web.openAccept`): then only projects to open go there.
//   - The page around hears when the person does something.
//   - The application gets no storage of its own: it would copy the media there and mix the projects of several windows.
//   - An application that knows nothing of a page around it (`gui.web.standalone`) gets here what others bring themselves: the
//     messages that it is ready and has written a file, and the calls that take media and projects.

(() => {
  const PART = 4 * 1024 * 1024;
  const NARROW_RATIO = 2;
  const START_CHECK_MS = 100;
  const tell = (message) => parent.postMessage(message, location.origin);

  Object.defineProperty(navigator, "storage", { value: {} });
  // On a narrow screen the page around shows the frame scaled down. The full density of a phone would then only cost
  // memory and time; the application takes the size of its picture from this ratio when it cannot ask for pixels.
  if (parent.workmuxNarrow) {
    Object.defineProperty(window, "devicePixelRatio", { value: Math.min(devicePixelRatio, NARROW_RATIO) });
    delete ResizeObserverEntry.prototype.devicePixelContentBoxSize;
  }

  if (parent.workmuxStandalone) embed(parent.workmuxStandalone);

  // Its object `window[api]` has request(), execute(), addFile() and readFile(), and `window[api + "Load"]` tells when it runs.
  function embed(api) {
    // Without the first storage it takes this one.
    Object.defineProperty(window, "indexedDB", { value: undefined });
    // Files it writes are downloads.
    const blobs = new Map();
    const { createObjectURL, revokeObjectURL } = URL;
    URL.createObjectURL = (blob) => {
      const url = createObjectURL.call(URL, blob);
      blobs.set(url, blob);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      blobs.delete(url);
      revokeObjectURL.call(URL, url);
    };
    const { click } = HTMLElement.prototype;
    HTMLAnchorElement.prototype.click = function () {
      const blob = this.download && blobs.get(this.href);
      if (!blob) return click.call(this);
      blob.arrayBuffer().then((bytes) => tell({ type: `${api}:save`, name: this.download, bytes: new Uint8Array(bytes) }));
    };
    const started = setInterval(() => {
      if (!window[`${api}Load`]?.readyMs) return;
      clearInterval(started);
      window[api] = adapt(window[api]);
      tell({ type: `${api}:ready` });
    }, START_CHECK_MS);
  }

  function adapt(app) {
    // It rejects with a text.
    const failing = (call) => async (...args) => {
      try {
        return await call(...args);
      } catch (err) {
        throw err instanceof Error ? err : new Error(String(err));
      }
    };
    // Its files are in one folder, and one with the name of another takes the place of that.
    const names = new Set();
    const freeName = (name) => {
      const [, stem, ending] = name.match(/^(.+?)(\.[^.]*)?$/);
      let free = name;
      for (let n = 2; names.has(free); n++) free = `${stem} (${n})${ending ?? ""}`;
      names.add(free);
      return free;
    };
    return {
      ...app,
      request: failing(app.request),
      execute: failing(app.execute),
      importFiles: failing(async (files) => {
        const paths = [];
        for (const file of files) paths.push(await app.addFile(file, freeName(file.name)));
        return { paths };
      }),
      openProject: failing(async (file) => {
        // Adding a project opens it, but does not tell when that fails.
        await app.execute("file.open", { path: await app.addFile(file) });
        // It looks for media on a disk, where a browser has none, and finds those it was given only when told.
        const { missing } = await app.execute("footage.missing", {});
        if (!missing.length) return;
        const steps = missing.map(({ item, path }) => ({ command: "footage.relink", params: { item, path } }));
        await app.execute("engine.batch", { atomic: false, steps });
        await app.execute("edit.purgeUndo", {});
      }),
    };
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

  const opens = parent.workmuxOpens;
  const hasProject = (files) => [...files].some(({ name }) => opens.projects.some((ending) => name.toLowerCase().endsWith(`.${ending}`)));
  const { click } = HTMLElement.prototype;
  const pick = (multiple) => {
    const input = Object.assign(document.createElement("input"), { type: "file", multiple });
    input.onchange = () => tell({ type: "workmux:files", files: [...input.files] });
    click.call(input);
  };
  const tellInput = () => tell({ type: "workmux:input" });
  if (opens) {
    window.addEventListener(
      "change",
      (event) => {
        const { type, accept, files } = event.target;
        if (type !== "file") return;
        // The click that opened the dialog may be minutes ago.
        tellInput();
        // A project can also be picked to compare it or to take slides from it.
        if (accept !== opens.accept || !hasProject(files)) return;
        event.stopImmediatePropagation();
        tell({ type: "workmux:files", files: [...files] });
        event.target.dispatchEvent(new Event("cancel"));
      },
      true,
    );
  } else {
    // An application that opens files through a field of its own never hears of the choice.
    HTMLInputElement.prototype.click = function () {
      if (this.type === "file") pick(this.multiple);
      else click.call(this);
    };
  }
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
      // A drag from another window brings no other event of the pointer.
      tellInput();
      if (opens && !hasProject(event.dataTransfer?.files ?? [])) return;
      event.stopImmediatePropagation();
      if (event.dataTransfer?.files.length) tell({ type: "workmux:files", files: [...event.dataTransfer.files] });
    },
    true,
  );

  for (const type of ["pointerdown", "pointerup", "keydown", "wheel", "touchend", "paste"]) window.addEventListener(type, tellInput, { capture: true, passive: true });
})();

// The printer of the person: which way to it this browser has, connecting, and one print at a time through niimbluelib.
// The course of a print follows PrintPreview.svelte of niimblue (MIT, MultiMote).

const lib = globalThis.niimbluelib;

const OTHER_BROWSER = "Open the window in Chrome or Edge on a computer, or in Chrome on Android for Bluetooth. Designing labels and downloading the PNG works here too.";
const KINDS = {
  bluetooth: { name: "Bluetooth", api: () => navigator.bluetooth?.requestDevice, client: () => new lib.NiimbotBluetoothClient() },
  usb: { name: "USB", feature: "serial", api: () => navigator.serial?.requestPort, client: () => new lib.NiimbotSerialClient() },
};

// A feature the browser has no policy for (Bluetooth in Chrome on Linux) is not "forbidden"; connecting will tell.
function allowed(feature) {
  const policy = document.permissionsPolicy ?? document.featurePolicy;
  return !policy?.features().includes(feature) || policy.allowsFeature(feature);
}
const blockedText = (name) => `${name} is turned off for this window by the page around it (its Permissions-Policy), not by your browser. ${name === "USB" ? "Connect over Bluetooth instead, or" : "Connect over USB instead, or"} ask the administrator of WorkMux to allow it.`;

/** Why the printer cannot be connected this way: { code, text }, null = it can be tried. */
export function obstacle(kind) {
  const { name, feature = kind, api } = KINDS[kind];
  if (!window.isSecureContext) return { code: "insecure", text: `${name} needs a secure address (https). Open WorkMux at its https address.` };
  if (!api()) return { code: "unsupported", text: `This browser cannot use ${name} from a web page. ${OTHER_BROWSER}` };
  if (!allowed(feature)) return { code: "blocked", text: blockedText(name) };
  return null;
}

// What went wrong while connecting, with the next step.
function connectFailure(kind, err) {
  const { name } = KINDS[kind];
  if (err.name === "SecurityError") return { code: "blocked", text: blockedText(name) };
  if (err.name === "NotFoundError" && /adapter/i.test(err.message)) return { code: "adapter", text: "Bluetooth is off or this computer has none. Turn it on in the system settings and connect again." };
  if (err.name === "NotFoundError" || err.name === "NotAllowedError") {
    const desktop = navigator.userAgent.includes("Electron") ? " If no list of devices appeared, the WorkMux desktop app cannot show it yet: open WorkMux in Chrome or Edge." : "";
    return { code: "cancelled", text: `No printer was picked. Turn the printer on, press Connect again and pick it in the list of the browser.${desktop}` };
  }
  const hint = kind === "bluetooth" ? "Check that the printer is on and near, and close the NIIMBOT app on phones: the printer talks to one device at a time." : "Check the cable and that no other program uses the port.";
  return { code: "failed", text: `The printer could not be connected (${err.message}). ${hint} Then connect again.` };
}

const PAPER = { lidClosed: "its lid is open", paperInserted: "it reports no paper" };

/** `onChange()` runs when the printer or its state changes. */
export function createPrinter({ onChange }) {
  let client = null;
  let kind = null;
  let name = null;
  let printing = false;

  /** The connected printer in the form the plugin takes, null without one. */
  function info() {
    if (!client) return null;
    const printer = client.getPrinterInfo();
    const state = client.getHeartbeatData();
    const { paperInfo } = client.getRfidInfo();
    return {
      transport: kind,
      name,
      model: client.getModelMetadata()?.model ?? null,
      model_id: printer.modelId ?? null,
      task: client.getPrintTaskType() ?? null,
      printhead_px: printer.printheadWidth || null,
      battery_percent: printer.batteryPercents ?? null,
      lid_closed: state.lidClosed ?? null,
      paper_inserted: state.paperInserted ?? null,
      paper_mm: paperInfo?.valid ? { width: paperInfo.paperWidth, height: paperInfo.paperHeight } : null,
      firmware: printer.softwareVersion ?? null,
      hardware: printer.hardwareVersion ?? null,
    };
  }

  /** Has to be called from a click. Resolves with null, or with what went wrong: { code, text }. */
  async function connect(wanted) {
    const why = obstacle(wanted);
    if (why) return why;
    const next = KINDS[wanted].client();
    try {
      const { deviceName } = await next.connect();
      await next.fetchHeartbeatData(); // the lid and the paper, otherwise known only after the first interval
      [client, kind, name] = [next, wanted, deviceName ?? "NIIMBOT"];
    } catch (err) {
      return connectFailure(wanted, err);
    }
    for (const event of ["heartbeat", "printerinfofetched", "rfidinfofetched"]) next.on(event, onChange);
    next.on("disconnect", () => {
      if (client !== next) return;
      client = null;
      onChange();
    });
    onChange();
    return null;
  }

  async function pixels(png) {
    const bytes = Uint8Array.from(atob(png), (c) => c.charCodeAt(0));
    const bitmap = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    Object.assign(canvas, { width: bitmap.width, height: bitmap.height });
    canvas.getContext("2d", { willReadFrequently: true }).drawImage(bitmap, 0, 0);
    return canvas;
  }

  /** Waits for `work`, but not longer than `stallMs` without progress and not after the printer is gone. */
  function watched(printer, stallMs, onProgress, work) {
    return new Promise((resolve, reject) => {
      let last = "";
      let at = Date.now();
      const moved = (key, state) => {
        if (key === last) return;
        [last, at] = [key, Date.now()];
        onProgress(state);
      };
      const sent = ({ progress }) => moved(`sent ${progress}`, { state: "sending", progress });
      const printed = ({ page, pagePrintProgress, pageFeedProgress }) => moved(`printed ${page} ${pagePrintProgress} ${pageFeedProgress}`, { state: "printing", page, progress: pagePrintProgress });
      const gone = () => end(reject, new Error("The connection to the printer was lost"));
      const timer = setInterval(() => {
        if (Date.now() - at >= stallMs) end(reject, Object.assign(new Error(`The printer made no progress for ${Math.round(stallMs / 1000)} s`), { stalled: true }));
      }, Math.min(1000, stallMs / 4));
      function end(settle, value) {
        clearInterval(timer);
        printer.off("printpacketprogress", sent);
        printer.off("printprogress", printed);
        printer.off("disconnect", gone);
        settle(value);
      }
      printer.on("printpacketprogress", sent);
      printer.on("printprogress", printed);
      printer.on("disconnect", gone);
      work().then(
        (value) => end(resolve, value),
        (err) => end(reject, err),
      );
    });
  }

  /**
   * Prints `job` once. `report({ state, started, … })` hears of the progress and the end; `started` is true from the
   * moment the printer may have been told to print. Nothing is tried again here, whatever goes wrong.
   */
  async function print(job, png, { stallMs, report }) {
    const printer = client;
    let started = false;
    let sent = false;
    let task = null;
    let outcome = { state: "done" };
    printing = true;
    try {
      if (!printer) throw new Error("The printer was disconnected before the print began");
      const { model, printDirection } = printer.getModelMetadata() ?? {};
      if (model !== job.model) throw new Error(`The label is for ${job.model}, the connected printer is ${model ?? "unknown"}`);
      const { SingleColor } = lib.PageColorType;
      const image = lib.ImageEncoder.encodeCanvas(await pixels(png), SingleColor, printDirection);
      task = printer.protocol.newPrintTask(printer.getPrintTaskType(), { totalPages: job.copies, density: job.density, labelType: job.label_type, pageColor: SingleColor });
      // Its questions would mix with the print; niimblue stops it too.
      printer.stopHeartbeat();
      started = true;
      report({ state: "sending", started, progress: 0 });
      await watched(printer, stallMs, (state) => report({ ...state, started }), async () => {
        await task.printInit();
        await task.printPage(image, job.copies);
        sent = true;
        await task.waitForPageFinished();
        await task.waitForFinished();
      });
    } catch (err) {
      outcome = { state: "failed", reason: await explain(printer, err) };
      // The rest of a label must not follow when the way to the printer opens up again.
      if (started && err.stalled && !sent) await printer.disconnect();
    }
    if (started && client === printer) {
      // Ends the job in the printer, also a broken one; what it already has is not sent again.
      printer.protocol.cancelStatusPoll();
      await task.printEnd().catch((err) => console.warn("PrintEnd failed:", err));
      if (client === printer) printer.startHeartbeat();
    }
    printing = false;
    report({ ...outcome, started });
  }

  // The printer often knows why it stands still.
  async function explain(printer, err) {
    if (!err.stalled || client !== printer) return err.message;
    const state = (await printer.fetchHeartbeatData()) ?? {};
    const reasons = Object.keys(PAPER).filter((key) => state[key] === false).map((key) => PAPER[key]);
    return `${err.message}: ${reasons.join(" and ") || "check the paper and the lid"}`;
  }

  return { info, connect, disconnect: () => client?.disconnect(), print, isPrinting: () => printing };
}

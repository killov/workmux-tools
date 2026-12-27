// The printer of this browser: finds it over Web Bluetooth or Web Serial, talks to it through niimbluelib (global
// `niimbluelib`) and prints one job at a time. Nothing here repeats a print.

const { ImageEncoder, LabelType, NiimbotBluetoothClient, NiimbotSerialClient, PageColorType, PrintError, findPrintTask, modelsLibrary, printTaskNames } = niimbluelib;

const BLUETOOTH_SERVICE = "e7810a71-73ae-499d-8c15-faa9aef0c3f2";
const PAPERS = { gaps: LabelType.WithGaps, black_mark: LabelType.Black, continuous: LabelType.Continuous, perforated: LabelType.Perforated, transparent: LabelType.Transparent };
const DPI_CLASS = { 2: 203, 3: 300 }; // what the printer reports, see ResolutionClass
const HEAD_PX = { 203: 384, 300: 576 }; // when it does not report its width
const END_MS = 3_000;

/** Print jobs of niimbluelib a person can choose when it does not know the right one for a printer. */
export const PRINT_TASKS = printTaskNames;

/** What this browser can do: `{ bluetooth, usb, reason }`, the reason in words when it can do neither. */
export function support() {
  if (!isSecureContext) return { bluetooth: false, usb: false, reason: "This page was opened over an insecure connection (http), so the browser does not let it use Bluetooth or USB. Open WorkMux at its https address." };
  const has = { bluetooth: Boolean(navigator.bluetooth?.requestDevice), usb: Boolean(navigator.serial?.requestPort) };
  const policy = document.featurePolicy;
  const allowed = (feature) => !policy?.features().includes(feature) || policy.allowsFeature(feature);
  const can = { bluetooth: has.bluetooth && allowed("bluetooth"), usb: has.usb && allowed("serial") };
  if (can.bluetooth || can.usb) return can;
  if (has.bluetooth || has.usb) return { ...can, reason: "This browser can use Bluetooth and USB, but the page around this window forbids it (Permissions Policy). Tell whoever runs this WorkMux." };
  return { ...can, reason: "This browser cannot reach a printer: Safari, every browser on iPhone and iPad, and most versions of Firefox have neither Web Bluetooth nor Web Serial. Open this window in Chrome or Edge on a computer, or in Chrome on Android. You can still design the label here and download it as PNG." };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function canvasOf(png) {
  const image = new Image();
  image.src = `data:image/png;base64,${png}`;
  await image.decode();
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [image.naturalWidth, image.naturalHeight];
  canvas.getContext("2d").drawImage(image, 0, 0);
  return canvas;
}

/** One connected printer. `onChange()` is called when what `info()` says changed, also when the printer is gone. */
export class Printer {
  constructor(onChange) {
    this.onChange = onChange;
    this.client = null;
    this.task = null; // the print job of niimbluelib for this model
    this.asksForTask = false; // niimbluelib knows no print job for this model, also for many of those it has data on
    this.printing = false;
  }

  /** `all` offers every NIIMBOT printer instead of the B21 family only. */
  async connectBluetooth(all) {
    const filters = all ? [...new Set(modelsLibrary.map(({ model }) => model[0]))].map((namePrefix) => ({ namePrefix })) : [{ namePrefix: "B21" }];
    if (all) filters.push({ services: [BLUETOOTH_SERVICE] });
    const authorizedDevice = await navigator.bluetooth.requestDevice({ filters, optionalServices: [BLUETOOTH_SERVICE] });
    await this.use(new NiimbotBluetoothClient(), { authorizedDevice }, "bluetooth");
  }

  async connectUsb() {
    await this.use(new NiimbotSerialClient(), { authorizedPort: await navigator.serial.requestPort() }, "usb");
  }

  async use(client, options, connection) {
    await this.disconnect();
    client.fetchRfidOnPrintEnd = false; // it would run into the next print
    await client.connect(options);
    this.client = client;
    this.connection = connection;
    this.task = client.getPrintTaskType() ?? null;
    this.asksForTask = !this.task;
    client.on("disconnect", () => {
      if (this.client !== client) return;
      this.client = null;
      this.onChange();
    });
    for (const event of ["heartbeat", "printerinfofetched", "rfidinfofetched"]) client.on(event, () => this.onChange());
    this.onChange();
  }

  async disconnect() {
    const { client } = this;
    this.client = null;
    if (!client) return;
    await client.disconnect().catch(() => {});
    this.onChange();
  }

  /** The person says how to print when niimbluelib does not know it. */
  chooseTask(task) {
    this.task = task;
    this.onChange();
  }

  /** For the page and the server; null without a printer. The serial number stays here. */
  info() {
    if (!this.client) return null;
    const { modelId, resolutionClass, printheadWidth, softwareVersion, batteryPercents } = this.client.getPrinterInfo();
    const meta = this.client.getModelMetadata();
    const { lidClosed, paperInserted } = this.client.heartbeatData;
    const { paperInfo } = this.client.rfidInfo;
    const dpi = DPI_CLASS[resolutionClass] ?? meta?.dpi ?? 203;
    return {
      model: meta?.model ?? `unknown model ${modelId}`,
      task: this.task,
      connection: this.connection,
      firmware: softwareVersion,
      dpi,
      head_px: printheadWidth || HEAD_PX[dpi],
      direction: meta?.printDirection ?? "top",
      density: { min: meta?.densityMin ?? 1, max: meta?.densityMax ?? 5, default: meta?.densityDefault ?? 3 },
      papers: Object.keys(PAPERS).filter((name) => !meta || meta.paperTypes.includes(PAPERS[name])),
      battery_percent: batteryPercents,
      cover_closed: lidClosed,
      paper_loaded: paperInserted,
      roll: paperInfo?.valid ? { width: paperInfo.paperWidth, height: paperInfo.paperHeight } : undefined,
    };
  }

  /**
   * Prints `job` once and says how it ended: `{ state, copies, printed, message }`. `done` only when the printer itself
   * reported all copies; `printed: false` only when no picture was sent to it.
   */
  async print({ png, copies, density, paper, timeout_ms }, onCopies) {
    const { client } = this;
    this.printing = true;
    let sent = false;
    let confirmed = 0;
    let printTask = null;
    let timer;
    let onLost;
    let onProgress;
    try {
      if (!client) throw new Error("The printer is not connected.");
      const canvas = await canvasOf(png);
      const image = ImageEncoder.encodeCanvas(canvas, PageColorType.SingleColor, client.getModelMetadata()?.printDirection ?? "top");
      const interrupted = new Promise((_resolve, reject) => {
        onLost = () => reject(new Error("The connection to the printer was lost during the print."));
        client.on("disconnect", onLost);
        timer = setTimeout(() => reject(new Error("The printer did not confirm the end of the print in time.")), timeout_ms);
      });
      // The page a printer reports is the one it is at; those before it are finished.
      onProgress = ({ page }) => {
        if (page - 1 <= confirmed) return;
        confirmed = page - 1;
        onCopies(confirmed);
      };
      client.on("printprogress", onProgress);
      // Nothing else may talk to the printer now: it ignores a packet after some commands.
      client.stopHeartbeat();
      await client.waitPacketExchangesFinish();
      const run = async () => {
        printTask = client.protocol.newPrintTask(this.task, { totalPages: copies, density, labelType: paper });
        await printTask.printInit();
        sent = true;
        await printTask.printPage(image, copies);
        await printTask.waitForPageFinished();
        await printTask.waitForFinished();
      };
      await Promise.race([run(), interrupted]);
      return { state: "done", copies, printed: true };
    } catch (err) {
      if (!sent) return { state: "failed", copies: 0, printed: false, message: sentence(err) };
      // An error the printer reports is certain, silence is not.
      return { state: err instanceof PrintError ? "failed" : "unknown", copies: confirmed, printed: true, message: sentence(err) };
    } finally {
      clearTimeout(timer);
      if (client) {
        client.off("disconnect", onLost);
        client.off("printprogress", onProgress);
        client.protocol.cancelStatusPoll();
        if (client.isConnected()) {
          if (printTask) await Promise.race([printTask.printEnd().catch(() => {}), sleep(END_MS)]);
          client.startHeartbeat();
        }
      }
      this.printing = false;
    }
  }
}

const PRINTER_ERRORS = { CoverOpen: "the cover is open", LackPaper: "there is no paper", LowBattery: "the battery is low", PaperOutException: "the paper ran out", Overheat: "the print head is too hot", PrinterBusy: "it is busy", WrongPaper: "it does not accept this paper" };

function sentence(err) {
  const name = err.message.match(/^Print error \d+: (\w+)$/)?.[1];
  const text = name ? `The printer reported an error: ${PRINTER_ERRORS[name] ?? name}` : err.message;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}

// Print jobs. The printer hangs on a page in somebody's browser, so a job goes there and its result comes back over a
// connection that can break at any moment. Two rules follow:
//
//   - A job is sent at most once. The page is first asked (offered) and only after its yes gets the label (start). There
//     is no second start for a job, whatever happens.
//   - What nobody confirmed is `unknown`, not `failed`: a person has to look at the printer. The same label prints again
//     only with `reprint`.
//
//   offered -> printing -> done | failed | unknown        offered -> cancelled (nothing was sent to the printer)

import { randomUUID } from "node:crypto";

import { ToolError } from "./label.mjs";

const OFFER_MS = 3_000;
const BASE_MS = 30_000; // of a job in the page: connection, transfer
const COPY_MS = 4_000; // and per copy, plus its length at 10 mm/s
const MARGIN_MS = 15_000; // the server gives up after the page does
const MAX_JOBS = 100;
const ACTIVE = ["offered", "printing"];
const CHECK_PRINTER = "Look at the printer and count the labels. Nothing is printed again on its own";

/** Refused because an earlier print of the label may be on paper. */
export class Reprint extends ToolError {}

const copiesText = (job) => `${job.copies_confirmed} of ${job.copies} ${job.copies === 1 ? "copy" : "copies"} confirmed`;

/** A page is `{ id, send(message) }`; `send` returns false when it is not connected. */
export function createPrintJobs({ offerMs = OFFER_MS, marginMs = MARGIN_MS, onChange = () => {} } = {}) {
  const jobs = []; // oldest first
  const waiting = new Set(); // functions to call after a change

  const active = () => jobs.find((job) => ACTIVE.includes(job.state));

  function change(job, values) {
    Object.assign(job, values);
    if (!ACTIVE.includes(job.state)) {
      clearTimeout(job.timer);
      delete job.order;
      job.finished_at = new Date().toISOString();
    }
    onChange(publicJob(job));
    for (const check of [...waiting]) check();
  }

  const cancel = (job, reason) => change(job, { state: "cancelled", message: `Nothing was printed: ${reason}` });
  const lose = (job, reason) => change(job, { state: "unknown", may_have_printed: true, message: `${reason} The label may have been printed, all copies, some or none (${copiesText(job)}). ${CHECK_PRINTER}.` });

  // Counts from the start and again when a lost page reports back.
  function limit(job) {
    clearTimeout(job.timer);
    job.timer = setTimeout(() => lose(job, "The window did not report the end of the print in time."), job.timeout_ms + marginMs);
  }

  // The last job that reached a printer with this label, by its file or by its pixels.
  const lastPrinted = ({ path, hash }) => jobs.findLast((job) => job.started && (job.path === path || job.hash === hash));

  /** Offers a job to `page`. `label` = { path, hash, png, height }, the rest are the print settings. */
  function start({ page, by, label, copies, density, paper, reprint = false }) {
    const running = active();
    if (running) throw new ToolError(`Another print is running (${running.path}, job ${running.job_id}); wait until it ends, print_status shows it`);
    const last = lastPrinted(label);
    if (last?.may_have_printed && last.state !== "done" && !reprint) {
      throw new Reprint(`${last.path} was sent to the printer at ${last.started} and it is not certain what came out (${copiesText(last)}). Ask the person to look at the printer. Print it again only when they want that, with reprint: true`);
    }
    const job = {
      job_id: randomUUID().slice(0, 8),
      page: page.id,
      path: label.path,
      hash: label.hash,
      by,
      copies,
      copies_confirmed: 0,
      state: "offered",
      message: "Waiting for the window",
      created_at: new Date().toISOString(),
      timeout_ms: BASE_MS + copies * (COPY_MS + label.height * 100),
      // Sent on accept and then forgotten, so that it cannot go out twice.
      order: { type: "start", png: label.png.toString("base64"), copies, density, paper },
    };
    jobs.push(job);
    if (jobs.length > MAX_JOBS) jobs.shift();
    job.timer = setTimeout(() => cancel(job, "the window did not answer in time. Is its browser tab asleep? Bring it to the front and print again."), offerMs);
    onChange(publicJob(job));
    if (!page.send({ type: "offer", job: job.job_id })) cancel(job, "the window has just disconnected.");
    return publicJob(job);
  }

  const answers = {
    accept(job, _message, page) {
      if (job.state !== "offered") return;
      const { order } = job;
      delete job.order;
      if (!page.send({ ...order, job: job.job_id, timeout_ms: job.timeout_ms })) return cancel(job, "the window has just disconnected.");
      limit(job);
      change(job, { state: "printing", started: new Date().toISOString(), message: "Sent to the printer" });
    },
    refuse(job, { reason }) {
      if (job.state === "offered") cancel(job, String(reason).slice(0, 300));
    },
    progress(job, { copies }) {
      if (!job.started || !["printing", "unknown"].includes(job.state)) return;
      if (job.state === "unknown") limit(job);
      change(job, { state: "printing", finished_at: undefined, may_have_printed: undefined, copies_confirmed: confirmed(job, copies), message: "Printing" });
    },
    result(job, { state, copies, printed, message }) {
      if (!job.started || !["printing", "unknown"].includes(job.state)) return;
      job.copies_confirmed = confirmed(job, copies);
      const text = String(message ?? "").slice(0, 300);
      if (state === "done" && job.copies_confirmed === job.copies) return change(job, { state: "done", may_have_printed: true, message: `Printed, the printer confirmed ${job.copies === 1 ? "the copy" : `all ${job.copies} copies`}` });
      if (state === "failed" && !printed) return change(job, { state: "failed", may_have_printed: false, message: `${text} Nothing was printed.` });
      if (state === "failed") return change(job, { state: "failed", may_have_printed: true, message: `${text} At least ${copiesText(job)}. ${CHECK_PRINTER}.` });
      lose(job, text);
    },
  };
  const confirmed = (job, copies) => (Number.isInteger(copies) ? Math.min(job.copies, Math.max(job.copies_confirmed, copies)) : job.copies_confirmed);

  function publicJob({ page, hash, order, timer, timeout_ms, ...job }) {
    return { ...job };
  }

  return {
    start,
    /** A message of a page about a job; only the page that got the job may speak about it. */
    message(page, message) {
      const job = jobs.find((j) => j.job_id === message.job);
      if (job?.page === page.id) answers[message.type]?.(job, message, page);
    },
    /** The connection to a page is gone. It may come back and tell how its job ended. */
    pageGone(page) {
      const job = jobs.find((j) => j.page === page.id && ACTIVE.includes(j.state));
      if (job?.state === "offered") cancel(job, "the window was closed.");
      else if (job) lose(job, "The connection to the window was lost during the print.");
    },
    active: () => (active() ? publicJob(active()) : null),
    /** The job `id`, without it the last one. */
    get(id) {
      const job = id ? jobs.find((j) => j.job_id === id) : jobs.at(-1);
      return job ? publicJob(job) : null;
    },
    /** Resolves with the job once it ended or after `ms`. */
    settled(id, ms) {
      return new Promise((resolve) => {
        const find = () => jobs.find((j) => j.job_id === id);
        const finish = () => {
          clearTimeout(timer);
          waiting.delete(check);
          resolve(publicJob(find()));
        };
        const check = () => !ACTIVE.includes(find().state) && finish();
        const timer = setTimeout(finish, ms);
        waiting.add(check);
        check();
      });
    },
  };
}

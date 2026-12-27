// Print jobs. The printer hangs on the page of a person, so a job is a conversation: the page is offered the job, claims
// it, is granted it once, prints and reports. Nothing is ever sent twice: a page prints only after a grant, a job has at
// most one, and what broke off after it is `unknown`, because labels may have come out.
//
//   waiting -> granted -> sending -> printing -> done
//      |          \----------\----------\-----> unknown   (a late report of the page may still settle it)
//      \-> failed: nothing was printed

import { randomUUID } from "node:crypto";

import { ToolError } from "./files.mjs";

const KEPT = 100;
const RUNNING = ["granted", "sending", "printing"];
const FINAL = ["done", "failed", "unknown"];

const MESSAGES = {
  waiting: () => "Waiting for the page with the printer to take the job.",
  granted: () => "The page has the job and starts printing.",
  sending: () => "The label is being sent to the printer.",
  printing: () => "The printer is printing.",
  done: (job) => `Printed, ${job.copies} ${job.copies === 1 ? "copy" : "copies"}.`,
  failed: (job) => `Nothing was printed: ${job.reason}`,
  unknown: (job) => `It is not certain whether the label was printed: ${job.reason} Ask the person to look at the printer and count the labels. Nothing is repeated on its own; print again only when they say so, with reprint: true.`,
};

/** The label may have been printed already; printing it needs `reprint`. */
export class UnclearPrint extends ToolError {}

/** `onChange(job)` hears of every change, as describe() gives it. */
export function createJobs({ claimMs, silenceMs, onChange }) {
  const jobs = new Map(); // id -> job, the oldest first
  let current = null; // the one job that is not over

  const describe = (job) => ({
    job_id: job.id,
    state: job.state,
    message: MESSAGES[job.state](job),
    reason: job.reason,
    path: job.path,
    revision: job.revision,
    copies: job.copies,
    density: job.density,
    label_type: job.labelType,
    page: job.page ?? undefined,
    progress_percent: job.progress ?? undefined,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
  });

  function arm(job, ms, expired) {
    clearTimeout(job.timer);
    job.timer = setTimeout(expired, ms);
    job.timer.unref();
  }

  function set(job, state, reason) {
    job.state = state;
    job.reason = reason;
    if (FINAL.includes(state)) {
      clearTimeout(job.timer);
      job.finishedAt = new Date().toISOString();
      if (current === job) current = null;
      for (const resolve of job.waiting.splice(0)) resolve();
    }
    onChange(describe(job));
  }

  const listen = (job) => arm(job, silenceMs, () => set(job, "unknown", `the page stopped reporting ${Math.round(silenceMs / 1000)} s ago.`));

  /** Offers a job to `page` ({ id, send }). Throws when another one is running or the last one of this label is unclear. */
  function start({ path, revision, copies, density, labelType, reprint, offer }, page) {
    if (current) throw new ToolError(`Another print is running (${current.path}, job ${current.id}, ${current.state}). Wait for it, print_status shows its progress. Nothing was printed for this call.`);
    const last = [...jobs.values()].findLast((job) => job.path === path);
    if (last?.state === "unknown" && !reprint) {
      throw new UnclearPrint(`The last print of ${path} (job ${last.id}) broke off and it is not certain whether the labels came out: ${last.reason} Nothing was printed now. Ask the person to look at the printer; when they want it printed again, call print with reprint: true.`);
    }
    const job = { id: randomUUID().slice(0, 8), state: "waiting", path, revision, copies, density, labelType, pageId: page.id, startedAt: new Date().toISOString(), waiting: [] };
    jobs.set(job.id, job);
    if (jobs.size > KEPT) jobs.delete(jobs.keys().next().value);
    current = job;
    arm(job, claimMs, () => set(job, "failed", `the page with the printer did not answer within ${Math.round(claimMs / 1000)} s. Ask the person to bring the Niimbot window to the front, or to reload it and connect the printer again.`));
    page.send({ type: "run", job: { id: job.id, path, copies, density, ...offer.job }, png: offer.png });
    onChange(describe(job));
    return job.id;
  }

  /** The page wants to print the job it was offered: true exactly once, and only while the job waits. */
  function claim(pageId, id) {
    const job = jobs.get(id);
    if (job?.state !== "waiting" || job.pageId !== pageId) return false;
    listen(job);
    set(job, "granted");
    return true;
  }

  /** What the page says about its job; `started` = the printer was told to print. */
  function report(pageId, id, { state, started, reason, page, progress }) {
    const job = jobs.get(id);
    if (!job || job.pageId !== pageId) return;
    const text = reason ? `${reason.replace(/[.\s]+$/, "")}.` : "the page gave no reason.";
    job.begun ||= started;
    if (state === "failed" && !job.begun) {
      if (job.state !== "done" && job.state !== "failed") set(job, "failed", text);
      return;
    }
    if (job.state === "unknown") {
      if (state === "done") set(job, "done");
      return;
    }
    if (!RUNNING.includes(job.state)) return;
    if (page !== undefined) job.page = page;
    if (progress !== undefined) job.progress = progress;
    if (state === "failed") return set(job, "unknown", text);
    if (state !== "done") listen(job);
    set(job, state);
  }

  /** The connection to a page is gone. */
  function pageGone(pageId) {
    if (current?.pageId !== pageId) return;
    if (current.state === "waiting") set(current, "failed", "the page with the printer was closed or lost its connection before it started.");
    else set(current, "unknown", "the connection to the page with the printer broke off while it was printing.");
  }

  /** Resolves when the job is over, after `ms`, or when the caller gives up. */
  function settled(id, ms, signal) {
    const job = jobs.get(id);
    if (FINAL.includes(job.state)) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener("abort", resolve, { once: true });
      job.waiting.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  return {
    start,
    claim,
    report,
    pageGone,
    settled,
    running: () => current && describe(current),
    /** Job `id`, or the last one. */
    status(id) {
      const job = id ? jobs.get(id) : [...jobs.values()].at(-1);
      if (!job) throw new ToolError(id ? `There is no print job ${id} here` : "Nothing has been printed in this conversation yet.");
      return describe(job);
    },
  };
}

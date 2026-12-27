// The states of a print job, with a page that is only a list of what it was sent.
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { UnclearPrint, createJobs } from "../jobs.mjs";

const PATH = "/work/a.niimlabel.json";
let jobs;
let page;
beforeEach(() => {
  jobs = createJobs({ claimMs: 60, silenceMs: 150, onChange: () => {} });
  page = { id: "page", sent: [], send: (message) => page.sent.push(message) };
});

const start = (more) => jobs.start({ path: PATH, revision: 1, copies: 1, density: 3, labelType: "with_gaps", reprint: false, offer: { job: {}, png: "" }, ...more }, page);
const state = (id) => jobs.status(id).state;
const begin = (more) => {
  const id = start(more);
  assert.ok(jobs.claim("page", id));
  jobs.report("page", id, { state: "sending", started: true });
  return id;
};

describe("print jobs", () => {
  test("a job is granted once, to the page it was offered to", () => {
    const id = start();
    assert.equal(jobs.claim("another", id), false);
    assert.equal(jobs.claim("page", id), true);
    assert.equal(jobs.claim("page", id), false);
    jobs.report("page", id, { state: "printing", started: true, page: 1, progress: 40 });
    assert.equal(jobs.status(id).progress_percent, 40);
    jobs.report("page", id, { state: "done", started: true });
    assert.equal(state(id), "done");
    assert.equal(page.sent.filter((message) => message.type === "run").length, 1);
  });

  test("a page that does not claim in time prints nothing, also not later", async () => {
    const id = start();
    await jobs.settled(id, 1000);
    assert.equal(state(id), "failed");
    assert.equal(jobs.claim("page", id), false);
    start(); // nothing was printed, so no reprint is needed
  });

  test("a connection that breaks before the claim is failed, after it unknown", () => {
    const first = start();
    jobs.pageGone("page");
    assert.equal(state(first), "failed");
    const second = begin();
    jobs.pageGone("page");
    assert.equal(state(second), "unknown");
    assert.equal(jobs.running(), null);
  });

  test("an unknown print is repeated only with reprint, also when the label was changed since", () => {
    begin();
    jobs.pageGone("page");
    assert.throws(() => start(), UnclearPrint);
    assert.throws(() => start({ revision: 2 }), UnclearPrint);
    start({ path: "/work/other.niimlabel.json" });
    jobs.pageGone("page");
    jobs.report("page", begin({ reprint: true }), { state: "done", started: true });
    start(); // the last one is clear again
  });

  test("a failure after the start is unknown, one before it failed", () => {
    const first = begin();
    jobs.report("page", first, { state: "failed", started: true, reason: "Print error 2: LackPaper" });
    assert.equal(state(first), "unknown");
    assert.match(jobs.status(first).message, /LackPaper\. Ask the person/);
    const second = start({ reprint: true });
    jobs.claim("page", second);
    jobs.report("page", second, { state: "failed", started: false, reason: "The printer was disconnected" });
    assert.equal(state(second), "failed");
  });

  test("a late report settles an unknown print, but cannot take back a start", () => {
    const done = begin();
    jobs.pageGone("page");
    jobs.report("page", done, { state: "done", started: true });
    assert.equal(state(done), "done");
    jobs.report("page", done, { state: "failed", started: false });
    assert.equal(state(done), "done");

    const begun = begin();
    jobs.pageGone("page");
    jobs.report("page", begun, { state: "failed", started: false });
    assert.equal(state(begun), "unknown");

    const never = start({ reprint: true });
    jobs.claim("page", never);
    jobs.pageGone("page");
    jobs.report("page", never, { state: "failed", started: false, reason: "no grant came" });
    assert.equal(state(never), "failed");
  });

  test("only one job runs, and one whose page falls silent ends as unknown", async () => {
    const id = begin();
    assert.throws(() => start({ path: "/work/b.niimlabel.json" }), /Another print is running/);
    await delay(100);
    jobs.report("page", id, { state: "printing", started: true });
    await delay(100);
    assert.equal(state(id), "printing");
    await jobs.settled(id, 1000);
    assert.equal(state(id), "unknown");
  });
});

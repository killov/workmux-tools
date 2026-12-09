// npm test: the pure helpers of server.mjs.
import { describe, test } from "node:test";
import assert from "node:assert/strict";

import { abortable, hhmm, isInside } from "../lib.mjs";

describe("hhmm", () => {
  test("rounds to whole minutes before splitting hours", () => {
    const cases = { 0: "0:00", 29: "0:00", 59: "0:01", 3570: "1:00", 3599: "1:00", 3629: "1:00", 3631: "1:01", 7199: "2:00" };
    for (const [s, expected] of Object.entries(cases)) assert.equal(hhmm(Number(s)), expected, `${s} s`);
  });

  test("never prints :60", () => {
    for (let s = 0; s <= 200000; s += 7) assert.match(hhmm(s), /^\d+:[0-5]\d$/, `${s} s`);
  });
});

describe("isInside", () => {
  test("accepts /work and paths below it, including names starting with ..", () => {
    for (const p of ["/work", "/work/a/b", "/work/..foo", "/work/a/..b/c"]) assert.equal(isInside("/work", p), true, p);
  });

  test("refuses paths outside /work", () => {
    for (const p of ["/work/..", "/work/../x", "/etc/passwd", "/workfoo", "/"]) assert.equal(isInside("/work", p), false, p);
  });
});

describe("abortable", () => {
  function spySignal() {
    const listeners = new Set();
    return {
      listeners,
      addEventListener: (type, fn) => type === "abort" && listeners.add(fn),
      removeEventListener: (type, fn) => type === "abort" && listeners.delete(fn),
      abort: () => listeners.forEach((fn) => fn()),
    };
  }

  test("removes the abort listener once resolved", async () => {
    const signal = spySignal();
    assert.equal(await abortable(signal, () => new Error("cancelled"), (resolve) => setImmediate(() => resolve("ok"))), "ok");
    assert.equal(signal.listeners.size, 0);
  });

  test("removes the abort listener once rejected", async () => {
    const signal = spySignal();
    await assert.rejects(abortable(signal, () => new Error("cancelled"), (_, reject) => reject(new Error("refused"))), /refused/);
    assert.equal(signal.listeners.size, 0);
  });

  test("rejects with the abort error on abort before it settles", async () => {
    const controller = new AbortController();
    const pending = abortable(controller.signal, () => new Error("cancelled"), () => {});
    controller.abort();
    await assert.rejects(pending, /cancelled/);
  });

  test("a later abort does nothing", async () => {
    const controller = new AbortController();
    let aborted = 0;
    await abortable(controller.signal, () => (aborted++, new Error("cancelled")), (resolve) => resolve());
    controller.abort();
    assert.equal(aborted, 0);
  });

  test("works without a signal", async () => {
    assert.equal(await abortable(undefined, () => new Error("cancelled"), (resolve) => resolve(1)), 1);
  });
});

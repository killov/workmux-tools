// npm test: the pure helpers of server.mjs.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ToolError, checkExportOptions, checkExportPath, isInside, resolveInWork, tail } from "../lib.mjs";

describe("isInside", () => {
  test("accepts /work and paths below it, including names starting with ..", () => {
    for (const p of ["/work", "/work/a/b", "/work/..foo", "/work/a/..b/c"]) assert.equal(isInside("/work", p), true, p);
  });

  test("refuses paths outside /work", () => {
    for (const p of ["/work/..", "/work/../x", "/etc/passwd", "/workfoo", "/"]) assert.equal(isInside("/work", p), false, p);
  });
});

describe("resolveInWork", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "blendercraft-test-")));
  const work = path.join(root, "work");
  fs.mkdirSync(work);
  fs.mkdirSync(path.join(root, "outside"));
  fs.symlinkSync(path.join(root, "outside"), path.join(work, "link"));
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  test("resolves relative and absolute paths inside the work dir", () => {
    assert.equal(resolveInWork(work, "crate.glb", "path"), path.join(work, "crate.glb"));
    assert.equal(resolveInWork(work, path.join(work, "a/b.blend"), "path"), path.join(work, "a/b.blend"));
    assert.equal(resolveInWork(work, "..foo.blend", "path"), path.join(work, "..foo.blend"));
  });

  test("refuses paths outside the work dir", () => {
    for (const p of ["../x.glb", "/tmp/x.glb", `${work}/../x.glb`]) assert.throws(() => resolveInWork(work, p, "path"), (err) => err instanceof ToolError && /is outside/.test(err.message), p);
  });

  test("refuses a symlink that leads outside", () => {
    assert.throws(() => resolveInWork(work, "link/x.glb", "path"), /through a symlink/);
  });

  test("refuses an empty or missing path", () => {
    for (const p of [undefined, "", "  ", 42]) assert.throws(() => resolveInWork(work, p, "path"), /needs a path/);
  });
});

describe("checkExportPath", () => {
  test("accepts the format's extensions, in any case", () => {
    for (const [format, file] of [["glb", "/work/a.glb"], ["fbx", "/work/a.FBX"], ["obj", "/work/a.obj"], ["stl", "/work/a.stl"], ["usd", "/work/a.usdz"], ["usd", "/work/a.usdc"]]) {
      assert.doesNotThrow(() => checkExportPath(format, file), `${format} ${file}`);
    }
  });

  test("refuses a mismatched extension or an unknown format", () => {
    assert.throws(() => checkExportPath("glb", "/work/a.gltf"), /does not match format glb/);
    assert.throws(() => checkExportPath("fbx", "/work/a"), /does not match format fbx/);
    assert.throws(() => checkExportPath("blend", "/work/a.blend"), /Unknown format/);
  });
});

describe("checkExportOptions", () => {
  test("passes exporter arguments through", () => {
    assert.deepEqual(checkExportOptions(undefined), {});
    assert.deepEqual(checkExportOptions({ use_selection: true }), { use_selection: true });
  });

  test("refuses the arguments the tool sets and non-objects", () => {
    for (const key of ["filepath", "directory", "export_format"]) assert.throws(() => checkExportOptions({ [key]: "/tmp/x" }), /cannot set/, key);
    for (const value of [null, [], "x"]) assert.throws(() => checkExportOptions(value), /must be an object/);
  });
});

describe("tail", () => {
  test("keeps short text as it is", () => {
    assert.equal(tail("abc", 10), "abc");
    assert.equal(tail(undefined, 10), undefined);
  });

  test("keeps the end of long text and marks the cut", () => {
    assert.equal(tail("0123456789", 4), "[... 6 characters cut ...]\n6789");
  });
});

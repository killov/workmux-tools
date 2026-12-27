// contract.mjs repeats the contract of the ArtCraft windows; WorkMux knows only one, so the two must agree.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as shared from "../../craft-common/gui/contract.mjs";
import * as own from "../contract.mjs";

test("agrees with craft-common/gui/contract.mjs", () => {
  for (const name of ["STATE_PATH", "OPEN_PATH", "CLOSE_PATH", "HUMAN_CHANGED"]) assert.equal(own[name], shared[name], name);

  const contracts = [own, shared].map(({ loadContract }) => {
    const env = { WORKMUX_UI_TOKEN: "secret" };
    const contract = loadContract(env);
    assert.deepEqual(env, {}, "the token leaves the environment");
    return contract;
  });
  const token = { "x-workmux-ui-token": "secret" };
  for (const headers of [{}, { "x-workmux-ui-token": "wrong" }, token, { ...token, "x-workmux-ui-role": "view" }, { ...token, "x-workmux-ui-role": "control" }, { ...token, "x-workmux-ui-role": "admin" }]) {
    const [mine, theirs] = contracts.map((contract) => [contract.allows({ headers }), contract.visitor({ headers })]);
    assert.deepEqual(mine, theirs, JSON.stringify(headers));
  }
  for (const { loadContract } of [own, shared]) assert.equal(loadContract({}).allows({ headers: { "x-workmux-ui-token": "" } }), false, "no token, no access");

  const [mine, theirs] = contracts;
  const info = { files: [], humanChangedAt: "2026-01-01T00:00:00.000Z" };
  for (const [open, window] of [[true, { requested: true, wanted: true, state: "open" }], [false, { requested: false }]]) {
    const [a, b] = [mine.answer({ open, ...info }), theirs.answer(window, info)].map((answer) => JSON.parse(JSON.stringify({ ...answer, webSocketPaths: [] })));
    assert.deepEqual(a, b);
  }
});

// GENERATED from craft-common/gui/contract.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window contract between WorkMux and a plugin: the only place with its names, values and answers.

import { createHash, timingSafeEqual } from "node:crypto";

// Documented by the manifest schema (https://app.workmux.com/schemas/workmux-plugin.v1.json, `ui`): the two POST paths
// on mcp.port, the token header on every request to ui.port, HTTP + WebSocket on 0.0.0.0.
export const OPEN_PATH = "/workmux/ui/open";
export const CLOSE_PATH = "/workmux/ui/close";
export const TOKEN_HEADER = "x-workmux-ui-token";

// UNCONFIRMED: the schema does not say how a plugin learns the token, what protects open/close and how a person's role
// arrives. Nothing here guesses a name: the values are null, and a null refuses — without a token no request to the
// window passes, without `callHeader`/`callSecret` open and close are refused, without `roleHeader`/`fullRole`
// everybody only watches.
// todo: replace by the platform's real names (WOR-1215) and drop CRAFT_GUI_CONTRACT, which the tests use to fill them.
const UNCONFIRMED = {
  uiToken: null, // expected value of TOKEN_HEADER
  callHeader: null, // header that proves an open/close call comes from WorkMux
  callSecret: null, // its expected value
  roleHeader: null, // header with the role of the person at the window
  fullRole: null, // its value for somebody who may work in the window; any other value only watches
};

const same = (a, b) => typeof a === "string" && typeof b === "string" && a !== "" && timingSafeEqual(digest(a), digest(b));
const digest = (s) => createHash("sha256").update(s).digest();

export function loadContract(env) {
  const c = { ...UNCONFIRMED, ...(env.CRAFT_GUI_CONTRACT ? JSON.parse(env.CRAFT_GUI_CONTRACT) : {}) };
  return {
    configured: Boolean(c.uiToken && c.callHeader && c.callSecret),
    /** May this request to mcp.port open or close the window? */
    allowsCall: (req) => Boolean(c.callHeader) && same(req.headers[c.callHeader], c.callSecret),
    /** null = refuse the request to ui.port, otherwise what the person may do. */
    visitor(req) {
      if (!same(req.headers[TOKEN_HEADER], c.uiToken)) return null;
      return { readOnly: !(c.roleHeader && same(req.headers[c.roleHeader], c.fullRole)) };
    },
    /** UNCONFIRMED: body of the answer to open and close; both answer at once, the switch goes on in the background. */
    callAnswer: (status) => ({ ok: true, state: status.state }),
  };
}

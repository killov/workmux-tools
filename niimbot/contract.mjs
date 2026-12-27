// The window contract between WorkMux and this plugin: paths, headers, roles and the shape of the answers. A small
// counterpart of craft-common/gui/contract.mjs, which belongs to the ArtCraft plugins; test/contract.test.mjs keeps the
// two in agreement.

import { createHash, timingSafeEqual } from "node:crypto";

// On mcp.port. All three answer 200 with the same JSON, see answer().
export const STATE_PATH = "/workmux/ui"; // GET, every few seconds
export const OPEN_PATH = "/workmux/ui/open"; // POST
export const CLOSE_PATH = "/workmux/ui/close"; // POST

// On ui.port.
export const SOCKET_PATH = "/ws";

/** Key in `_meta` of a tool result: a person changed a label. WorkMux writes the message for the agent from it. */
export const HUMAN_CHANGED = "workmux/human-changed";

const TOKEN_ENV = "WORKMUX_UI_TOKEN";
const TOKEN_HEADER = "x-workmux-ui-token";
const ROLE_HEADER = "x-workmux-ui-role";
const FULL_ROLE = "control"; // may work in the window; `view` and anything else only watches

const digest = (s) => createHash("sha256").update(s).digest();
const same = (a, b) => typeof a === "string" && typeof b === "string" && b !== "" && timingSafeEqual(digest(a), digest(b));

export function loadContract(env) {
  const token = env[TOKEN_ENV];
  delete env[TOKEN_ENV];
  const allows = (req) => same(req.headers[TOKEN_HEADER], token);
  return {
    /** Does this request, to either port, come from WorkMux? Never without a token in the environment. */
    allows,
    /** null = refuse the request to ui.port, otherwise what the person may do. */
    visitor: (req) => (allows(req) ? { readOnly: req.headers[ROLE_HEADER] !== FULL_ROLE } : null),
    /** Body of the answer to the three calls on mcp.port. The window needs no start, so it is never `opening`. */
    answer: ({ open, files, humanChangedAt }) => ({ state: open ? "open" : "closed", humanChangedAt, files, webSocketPaths: [SOCKET_PATH] }),
  };
}

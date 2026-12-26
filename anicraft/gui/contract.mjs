// GENERATED from craft-common/gui/contract.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The window contract between WorkMux and a plugin: the only place with its names, values and answers.

import { createHash, timingSafeEqual } from "node:crypto";

// On mcp.port. All three answer 200 with the same JSON, see answer().
export const STATE_PATH = "/workmux/ui"; // GET, every few seconds
export const OPEN_PATH = "/workmux/ui/open"; // POST
export const CLOSE_PATH = "/workmux/ui/close"; // POST

// WebSockets on ui.port; `page` only when the application also runs in the browser.
export const SOCKET_PATHS = { vnc: "/vnc", audio: "/audio", status: "/status", page: "/page" };

/** Key in `_meta` of a tool result: a person changed the document. WorkMux writes the message for the agent from it. */
export const HUMAN_CHANGED = "workmux/human-changed";

const TOKEN_ENV = "WORKMUX_UI_TOKEN";
const TOKEN_HEADER = "x-workmux-ui-token";
const ROLE_HEADER = "x-workmux-ui-role";
const FULL_ROLE = "control"; // may work in the window; `view` and anything else only watches

const digest = (s) => createHash("sha256").update(s).digest();
const same = (a, b) => typeof a === "string" && typeof b === "string" && b !== "" && timingSafeEqual(digest(a), digest(b));

// The states WorkMux knows are closed, opening, open and error. `requested`: WorkMux has the window open; `wanted`: the
// application should run, false after a failure until somebody opens it again.
function outerState({ state, requested, wanted }) {
  if (!requested) return "closed";
  if (!wanted) return state === "failed" || state === "crashed" ? "error" : "opening";
  return state === "open" ? "open" : "opening";
}

export function loadContract(env, { web = false } = {}) {
  const token = env[TOKEN_ENV];
  // No process the plugin starts may inherit it.
  delete env[TOKEN_ENV];
  const allows = (req) => same(req.headers[TOKEN_HEADER], token);
  return {
    /** Does this request, to either port, come from WorkMux? Never without a token in the environment. */
    allows,
    /** null = refuse the request to ui.port, otherwise what the person may do. */
    visitor: (req) => (allows(req) ? { readOnly: req.headers[ROLE_HEADER] !== FULL_ROLE } : null),
    /** Body of the answer to the three calls on mcp.port. */
    answer(window, { files, humanChangedAt }) {
      const state = outerState(window);
      return {
        state,
        error: state === "error" ? window.message || "The window ended." : undefined,
        humanChangedAt,
        files,
        webSocketPaths: Object.values(SOCKET_PATHS).filter((name) => web || name !== SOCKET_PATHS.page),
      };
    },
  };
}

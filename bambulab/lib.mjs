// Pure helpers of server.mjs, kept apart so the tests can import them without starting the server.
import path from "node:path";

export function isInside(dir, p) {
  const rel = path.relative(dir, p);
  return rel === "" || !(rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel));
}

// Rounded to whole minutes first, so 3599 s reads 1:00 and never 0:60.
export function hhmm(s) {
  const m = Math.round(s / 60);
  return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, "0")}`;
}

// `new Promise(executor)` that rejects with abortError() on abort; the abort listener is removed once it settles,
// so a long-lived signal does not keep a listener per call.
export async function abortable(signal, abortError, executor) {
  let onAbort;
  try {
    return await new Promise((resolve, reject) => {
      onAbort = () => reject(abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      executor(resolve, reject);
    });
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }
}

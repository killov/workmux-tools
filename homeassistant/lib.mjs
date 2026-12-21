// Pure helpers of server.mjs, kept apart so the tests can import them without starting the server.

// Base URL without a trailing "/" and "/api", or null when it is not a plain http(s) URL.
export function normalizeBaseUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return null;
  return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/api$/, "");
}

// aa:bb:cc:dd:ee:ff from the usual notations (":", "-", Cisco dots, no separators), or null.
export function normalizeMac(value) {
  const mac = value.trim().toLowerCase();
  if (!/^[0-9a-f]{2}([:-]?)(?:[0-9a-f]{2}\1){4}[0-9a-f]{2}$/.test(mac) && !/^[0-9a-f]{4}\.[0-9a-f]{4}\.[0-9a-f]{4}$/.test(mac)) return null;
  return mac.replace(/[^0-9a-f]/g, "").match(/../g).join(":");
}

export const isEntityId = (value) => /^[a-z0-9_]+\.[a-z0-9_]+$/.test(value);

export const isWakeEntityId = (value) => isEntityId(value) && /^(button|switch)\./.test(value);

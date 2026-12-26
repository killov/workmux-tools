// What the versions of the page share.

export const RETRY_MS = 1_000;
export const $ = (id) => document.getElementById(id);
export const wsUrl = (name) => new URL(name, location.href.replace(/^http/, "ws").replace(/[?#].*$/, "")).href;

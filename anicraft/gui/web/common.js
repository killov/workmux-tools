// GENERATED from craft-common/gui/web/common.js by craft-common/sync.mjs — do not edit, run the sync instead.
// What the versions of the page share.

export const RETRY_MS = 1_000;
export const $ = (id) => document.getElementById(id);
export const wsUrl = (name) => new URL(name, location.href.replace(/^http/, "ws").replace(/[?#].*$/, "")).href;

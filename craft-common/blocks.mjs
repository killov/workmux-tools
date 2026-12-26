// server.mjs and Dockerfile.in hold the window (gui/) between marker lines `gui:begin` and `gui:end`. A plugin without a
// window gets the file without these blocks, so nothing of the window reaches its image.

const MARKER_RE = /^\s*(?:\/\/|#) gui:(begin|end)\s*$/;

/** `text` for a plugin with (`gui` true) or without a window; the marker lines go in both cases. */
export function renderBlocks(text, gui) {
  let inside = false;
  const lines = text.split("\n").filter((line) => {
    const marker = line.match(MARKER_RE)?.[1];
    if (!marker) return gui || !inside;
    if (inside === (marker === "begin")) throw new Error(`unpaired gui:${marker}`);
    inside = marker === "begin";
    return false;
  });
  if (inside) throw new Error("gui:begin without gui:end");
  return lines.join("\n");
}

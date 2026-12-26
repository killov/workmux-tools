// server.mjs and Dockerfile.in hold the window (gui/) between marker lines `gui:begin` and `gui:end`, Dockerfile.in also
// its version that runs in the browser between `web:begin` and `web:end`. A plugin without them gets the file without
// these blocks, so nothing of it reaches its image.

const MARKER_RE = /^\s*(?:\/\/|#) (gui|web):(begin|end)\s*$/;

/** `text` with only those blocks whose name is in `wanted`; the marker lines always go. */
export function renderBlocks(text, wanted) {
  let inside = null;
  const lines = text.split("\n").filter((line) => {
    const [, name, edge] = line.match(MARKER_RE) ?? [];
    if (!name) return !inside || wanted.includes(inside);
    if (inside !== (edge === "begin" ? null : name)) throw new Error(`unpaired ${name}:${edge}`);
    inside = edge === "begin" ? name : null;
    return false;
  });
  if (inside) throw new Error(`${inside}:begin without ${inside}:end`);
  return lines.join("\n");
}

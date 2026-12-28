// GENERATED from craft-common/gui/web/zoom.js by craft-common/sync.mjs — do not edit, run the sync instead.
// Zoom and moving on a narrow page, the same in both versions of the window. The application does not rearrange for a
// narrow page: it keeps its width, is scaled down, and can be zoomed and moved.

import { $ } from "./common.js";

export const NARROW = 1000; // the application does not fit into less; a narrower page shows it scaled down
const MAX_ZOOM = 4;

/**
 * Runs the button #zoom and the pad #pan for the application inside `box`. `draw` gets the size of the box, whether it is
 * narrow, the zoom, and the position `x`, `y` of the enlarged application in it, after every change of them.
 */
export function startZoom(box, draw) {
  const [pad, button] = [$("pan"), $("zoom")];
  let zoom = 1;
  let pan = { x: 0, y: 0 };
  const fingers = new Map();

  function setMoving(on) {
    pad.hidden = !on;
    button.setAttribute("aria-pressed", String(on));
    fingers.clear();
  }

  function layout() {
    const { clientWidth: width, clientHeight: height } = box;
    const narrow = width < NARROW;
    button.hidden = !narrow;
    if (!narrow) {
      zoom = 1;
      setMoving(false);
    }
    pan = { x: Math.min(0, Math.max(pan.x, width * (1 - zoom))), y: Math.min(0, Math.max(pan.y, height * (1 - zoom))) };
    draw({ width, height, narrow, zoom, ...pan });
  }

  const spread = () => {
    const [a, b] = [...fingers.values()];
    return { x: (a.x + (b ?? a).x) / 2, y: (a.y + (b ?? a).y) / 2, distance: b ? Math.hypot(a.x - b.x, a.y - b.y) : 0 };
  };
  pad.onpointerdown = (event) => {
    pad.setPointerCapture(event.pointerId);
    if (fingers.size < 2) fingers.set(event.pointerId, { x: event.offsetX, y: event.offsetY });
  };
  pad.onpointermove = (event) => {
    if (!fingers.has(event.pointerId)) return;
    const before = spread();
    fingers.set(event.pointerId, { x: event.offsetX, y: event.offsetY });
    const now = spread();
    const wanted = before.distance ? Math.min(MAX_ZOOM, Math.max(1, (zoom * now.distance) / before.distance)) : zoom;
    // The point between the fingers stays under them.
    pan = { x: now.x - ((before.x - pan.x) * wanted) / zoom, y: now.y - ((before.y - pan.y) * wanted) / zoom };
    zoom = wanted;
    layout();
  };
  pad.onpointerup = pad.onpointercancel = (event) => fingers.delete(event.pointerId);
  button.onclick = () => {
    const on = pad.hidden;
    setMoving(on);
    if (on && zoom === 1) zoom = 2;
    layout();
  };

  const sizes = new ResizeObserver(layout);
  sizes.observe(box);
  return {
    layout,
    stop() {
      sizes.disconnect();
      setMoving(false);
      button.hidden = true;
    },
  };
}

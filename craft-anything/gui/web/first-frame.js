// GENERATED from craft-common/gui/web/first-frame.js by craft-common/sync.mjs — do not edit, run the sync instead.
// Decides when a new connection of the cloud version shows the application, and when to try a failed one again.

export const CHECK_MS = 100;
export const PICTURE_MS = 20_000; // a connection without a picture for this long is given up
const SETTLED_MS = 1_000; // another size than the page asked for has to stay this long
const PLAIN_MS = 2_000; // so has a picture that looks as if the application had not drawn it
const RETRIES_MS = [1_000, 2_000, 4_000, 8_000];

/** The delay before the next attempt after `failures` in a row; null = stop trying. */
export const retryDelay = (failures) => RETRIES_MS[failures - 1] ?? null;

const BLACK = 0;
const colour = (pixels, i) => (pixels[i] << 16) | (pixels[i + 1] << 8) | pixels[i + 2];

// Every pixel came from the machine: noVNC leaves the canvas transparent until then, also where it grows.
function arrived({ pixels }) {
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return false;
  return true;
}

// The display is black where the application has not drawn yet: all of it, or the right or bottom part after it grew.
function drawn({ pixels, columns, rows }) {
  const at = (x, y) => colour(pixels, 4 * (y * columns + x));
  const some = (count, differs) => Array.from({ length: count }, (_, i) => i).some(differs);
  return (
    some(columns * rows, (i) => colour(pixels, 4 * i) !== colour(pixels, 0)) &&
    some(rows, (y) => at(columns - 1, y) !== BLACK) &&
    some(columns, (x) => at(x, rows - 1) !== BLACK)
  );
}

/**
 * Watches one connection. The returned function takes a small sample of the picture (RGBA `pixels` in `columns` × `rows`),
 * its `size` and the size the page `wants` ("1600x900"), and says whether a person can work in it.
 */
export function watchPicture() {
  let size = "";
  let since = 0;
  return (sample, now) => {
    if (sample.size !== size || !arrived(sample)) {
      size = sample.size;
      since = now;
    }
    if (!arrived(sample)) return false;
    // A picture can also be plain or black at its edge for good, e.g. a video over the whole window.
    if (now - since >= PLAIN_MS) return true;
    return drawn(sample) && (size === sample.wants || now - since >= SETTLED_MS);
  };
}

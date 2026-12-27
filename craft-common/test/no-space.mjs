// Loaded into the plugin with NODE_OPTIONS=--import: a file `no-space` next to its /work makes copies into /work fail in the
// middle, like a full disk. The number in the file says how many still succeed. Permissions would not stop a test run by root.

import fs from "node:fs";
import path from "node:path";

const { copyFileSync } = fs;
const work = process.env.WORK_DIR;

fs.copyFileSync = (from, to, ...rest) => {
  const flag = work && path.join(path.dirname(work), "no-space");
  if (!flag || !String(to).startsWith(`${work}/`) || !fs.existsSync(flag)) return copyFileSync(from, to, ...rest);
  const left = Number(fs.readFileSync(flag, "utf8"));
  if (left) {
    fs.writeFileSync(flag, String(left - 1));
    return copyFileSync(from, to, ...rest);
  }
  fs.writeFileSync(to, fs.readFileSync(from).subarray(0, 5));
  throw Object.assign(new Error(`ENOSPC: no space left on device, copyfile '${from}' -> '${to}'`), { code: "ENOSPC" });
};

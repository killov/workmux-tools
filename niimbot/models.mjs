// The printer models of niimbluelib as the label format and the window need them. What a model can do comes from the
// library's table, nothing here is guessed. Whether a model can be printed on is decided when it connects, see
// web/printer.js.

import { LabelType, modelsLibrary } from "@mmote/niimbluelib";

export const DEFAULT_MODEL = "B21_PRO";
export const MODELS_URL = "https://github.com/MultiMote/niimbluelib/issues/1";

// Name in label files and tools -> value in the protocol. Heat shrink tubes need parameters a label does not have.
export const LABEL_TYPES = {
  with_gaps: LabelType.WithGaps,
  black: LabelType.Black,
  continuous: LabelType.Continuous,
  perforated: LabelType.Perforated,
  transparent: LabelType.Transparent,
  pvc_tag: LabelType.PvcTag,
  black_mark_gap: LabelType.BlackMarkGap,
};

// The printer reports the width of its print head when it connects and that value decides. This one is a hint for the
// editor and the fallback when the printer does not answer: `printheadPixels` of B21_PRO in niimbluelib 0.49.1
// (src/printer_models.ts), which later versions no longer list.
const HEAD_PX = { B21_PRO: 591 };

export const MODELS = Object.fromEntries(
  modelsLibrary.map((m) => [
    m.model,
    {
      model: m.model,
      dpi: m.dpi,
      direction: m.printDirection, // "top": the width of the label lies along the print head, "left": its height does
      density: { min: m.densityMin, max: m.densityMax, default: m.densityDefault },
      label_types: Object.keys(LABEL_TYPES).filter((name) => m.paperTypes.includes(LABEL_TYPES[name])),
      head_px: HEAD_PX[m.model] ?? null,
    },
  ]),
);

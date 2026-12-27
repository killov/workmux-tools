// The label in the editor. The page works on `label` at once and saves the difference to `synced`, the last state the
// plugin sent. What the bot or somebody else changes meanwhile comes in item by item; own unsaved items stay.

const SAVE_MS = 400;

// Items are flat; the plugin may order their fields another way.
const same = (a, b) => Boolean(a && b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((key) => a[key] === b[key]);
const byId = (label) => new Map(label.items.map((item) => [item.id, item]));

export const PROPERTIES = ["model", "width_mm", "height_mm", "label_type", "density"];

/** `save({ path, base, properties, items })` resolves when it is saved, `onChange()` runs after every change. */
export function createDocument({ save, onChange, onState, onError }) {
  const doc = { path: null, label: null };
  let synced = null;
  let timer = null;
  let saving = null;
  let past = []; // steps back: { properties, items } as they were before
  let future = [];

  // What `to` has different from `from`, in the form change() of the plugin takes.
  function difference(from, to) {
    const properties = Object.fromEntries(PROPERTIES.filter((key) => from[key] !== to[key]).map((key) => [key, to[key]]));
    const [before, after] = [byId(from), byId(to)];
    const items = {};
    for (const [id, item] of after) if (!same(item, before.get(id))) items[id] = item;
    for (const id of before.keys()) if (!after.has(id)) items[id] = null;
    return Object.keys(properties).length || Object.keys(items).length ? { properties, items } : null;
  }

  function apply({ properties, items }) {
    const all = byId(doc.label);
    for (const [id, item] of Object.entries(items)) {
      if (item) all.set(id, item);
      else all.delete(id);
    }
    doc.label = { ...doc.label, ...properties, items: [...all.values()] };
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(flush, SAVE_MS);
    onState("saving");
  }

  /** Saves what is not saved yet; resolves when nothing is left, rejects when it could not be saved. */
  async function flush({ undoable = true } = {}) {
    clearTimeout(timer);
    timer = null;
    await saving?.catch(() => {});
    const wanted = synced && difference(synced, doc.label);
    if (!wanted) return onState("saved");
    const step = difference(doc.label, synced);
    saving = save({ path: doc.path, base: synced.revision, ...wanted });
    try {
      await saving;
      if (undoable) {
        past.push(step);
        future = [];
      }
      onState(timer ? "saving" : "saved");
    } catch (err) {
      const conflict = err.reply?.conflict;
      if (conflict) {
        // The other side was first with these items; the rest of the change is saved again.
        const theirs = byId(conflict.label);
        const taken = difference(doc.label, conflict.label);
        synced = conflict.label;
        if (taken) {
          const ids = conflict.ids.filter((id) => id !== null);
          apply({ properties: conflict.ids.includes(null) ? taken.properties : {}, items: Object.fromEntries(ids.map((id) => [id, theirs.get(id) ?? null])) });
        }
        if (difference(synced, doc.label)) schedule();
      } else if (err.reply) doc.label = synced; // refused
      onError(err);
      onState(err.reply ? "saved" : "offline");
      onChange();
      throw err;
    } finally {
      saving = null;
    }
  }

  async function travel(from, to) {
    await flush().catch(() => {});
    const step = from.pop();
    if (!step) return;
    const before = doc.label;
    apply(step);
    const back = difference(doc.label, before);
    if (back) to.push(back);
    onChange();
    await flush({ undoable: false }).catch(() => {});
  }

  return Object.assign(doc, {
    /** The plugin sent the label: the one just opened, or a change of the one that is. */
    receive(path, label) {
      if (path !== doc.path) {
        clearTimeout(timer);
        timer = null;
        [past, future] = [[], []];
        Object.assign(doc, { path, label });
        onState("saved");
      } else {
        const mine = difference(synced, doc.label);
        doc.label = label;
        if (mine) apply(mine);
        // Left from the time without a connection.
        if (mine && !timer && !saving) schedule();
      }
      synced = label;
      onChange();
    },
    /** The label is not there any more. */
    close() {
      clearTimeout(timer);
      timer = null;
      synced = null;
      Object.assign(doc, { path: null, label: null });
      onState("saved");
      onChange();
    },
    /** Changes properties of the label or items (id -> item or null) and saves them in a moment. */
    edit({ properties = {}, items = {} }) {
      apply({ properties, items });
      schedule();
      onChange();
    },
    flush,
    undo: () => travel(past, future),
    redo: () => travel(future, past),
    canUndo: () => past.length > 0,
    canRedo: () => future.length > 0,
    item: (id) => doc.label?.items.find((item) => item.id === id),
  });
}

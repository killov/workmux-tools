// The label on the screen: the canvas shows the very dots the printer gets, boxes above it are there to select, drag and
// resize with a mouse, a finger or the arrow keys.

const MM_PER_INCH = 25.4;
const SCREEN_DOTS_PER_MM = 96 / MM_PER_INCH;
const STEP_MM = 0.5; // one press of an arrow key
const MIN_MM = 1;

const round = (mm) => Math.round(mm * 10) / 10;

/**
 * `draw(canvas, label)` draws the label and returns its problems. `onEdit(id, fields)` hears of a box that was moved or
 * resized, `onSelect(id)` of a selection.
 */
export function createEditor({ stage, canvas, desk, draw, onEdit, onSelect, onRemove }) {
  let label = null;
  let selected = null;
  let readOnly = true;
  let drag = null; // { id, pointer, resize, startX, startY, box, now }

  const pxPerMm = () => stage.clientWidth / label.width_mm;

  function fit() {
    if (!label) return;
    const room = Math.max(120, desk.clientWidth - 24);
    // Up to three times its real size, as large as the window lets it.
    const scale = Math.min(room / label.width_mm, 3 * SCREEN_DOTS_PER_MM, Math.max(200, window.innerHeight * 0.6) / label.height_mm);
    stage.style.width = `${label.width_mm * scale}px`;
    stage.style.height = `${label.height_mm * scale}px`;
  }

  function place(box, item) {
    box.style.left = `${(item.x / label.width_mm) * 100}%`;
    box.style.top = `${(item.y / label.height_mm) * 100}%`;
    box.style.width = `${(item.width / label.width_mm) * 100}%`;
    box.style.height = `${(item.height / label.height_mm) * 100}%`;
  }

  const boxOf = (id) => [...stage.querySelectorAll(".box")].find((box) => box.dataset.id === id);

  function show(next, options) {
    label = next;
    readOnly = options.readOnly;
    if (!label) return [];
    if (!label.items.some((item) => item.id === selected)) selected = null;
    stage.classList.toggle("fixed", readOnly);
    fit();
    const shown = drag ? { ...label, items: label.items.map((item) => (item.id === drag.id ? { ...item, ...drag.now } : item)) } : label;
    const problems = draw(canvas, shown);
    const bad = new Map(problems.map(({ id, message }) => [id, message]));
    // The largest boxes first, so that a frame does not cover what is inside it.
    const items = [...shown.items].sort((a, b) => b.width * b.height - a.width * a.height);
    for (const box of stage.querySelectorAll(".box")) if (!items.some((item) => item.id === box.dataset.id)) box.remove();
    items.forEach((item, i) => {
      const box = boxOf(item.id) ?? newBox(item.id);
      place(box, item);
      box.style.zIndex = item.id === selected ? items.length : i;
      box.classList.toggle("selected", item.id === selected);
      box.classList.toggle("bad", bad.has(item.id));
      box.title = bad.get(item.id) ?? "";
      box.setAttribute("aria-label", `${item.type} ${item.text ?? item.path ?? ""}`.trim());
    });
    return problems;
  }

  function newBox(id) {
    const box = document.createElement("div");
    box.className = "box";
    box.dataset.id = id;
    box.tabIndex = 0;
    box.setAttribute("role", "button");
    const handle = document.createElement("span");
    handle.className = "handle";
    box.append(handle);
    stage.append(box);
    return box;
  }

  function select(id) {
    if (id === selected) return;
    selected = id;
    onSelect(id);
  }

  stage.addEventListener("pointerdown", (event) => {
    const box = event.target.closest(".box");
    select(box?.dataset.id ?? null);
    if (!box || readOnly || drag || event.button !== 0) return;
    const { x, y, width, height } = label.items.find((item) => item.id === box.dataset.id);
    drag = { id: box.dataset.id, pointer: event.pointerId, resize: event.target.classList.contains("handle"), startX: event.clientX, startY: event.clientY, box: { x, y, width, height }, now: null };
    box.setPointerCapture(event.pointerId);
  });

  stage.addEventListener("pointermove", (event) => {
    if (event.pointerId !== drag?.pointer) return;
    const dx = (event.clientX - drag.startX) / pxPerMm();
    const dy = (event.clientY - drag.startY) / pxPerMm();
    const { x, y, width, height } = drag.box;
    if (drag.resize) drag.now = { width: Math.max(MIN_MM, round(width + dx)), height: Math.max(MIN_MM, round(height + dy)) };
    else if (drag.now || Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) > 3) drag.now = { x: round(x + dx), y: round(y + dy) };
    if (drag.now) show(label, { readOnly });
  });

  function drop(event) {
    if (event.pointerId !== drag?.pointer) return;
    const { id, now } = drag;
    drag = null;
    if (now && event.type === "pointerup") onEdit(id, now);
    else show(label, { readOnly });
  }
  stage.addEventListener("pointerup", drop);
  stage.addEventListener("pointercancel", drop);

  stage.addEventListener("focusin", (event) => select(event.target.closest(".box")?.dataset.id ?? null));

  stage.addEventListener("keydown", (event) => {
    const item = label?.items.find(({ id }) => id === selected);
    if (!item || readOnly) return;
    const step = { ArrowLeft: [-STEP_MM, 0], ArrowRight: [STEP_MM, 0], ArrowUp: [0, -STEP_MM], ArrowDown: [0, STEP_MM] }[event.key];
    if (step) onEdit(item.id, { x: round(item.x + step[0]), y: round(item.y + step[1]) });
    else if (event.key === "Delete" || event.key === "Backspace") onRemove(item.id);
    else return;
    event.preventDefault();
  });

  new ResizeObserver(fit).observe(desk);

  return { show, select, selected: () => selected };
}

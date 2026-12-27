// GENERATED from craft-common/gui/investigation.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The document of Craft Anything: an investigation, that is the open targets, the evidence, the unknowns, the notes
// (brief, plan, hypotheses, findings, handoff), the names and comments of addresses and the cursor. No tool saves or opens it
// whole, so it is read and written piece by piece through the tools a bot has as well, the same way in a headless engine
// and in the window. `run(name, args)` calls a tool and answers its JSON; it throws when the tool fails.
//
// In a file it is an evidence bundle (core_evidence_import takes it) with the rest under EXTRA.

import fs from "node:fs";

const EXTRA = "workmux";
const RAW = "raw-binary";
// Tools that write names, comments and bookmarks. Comments cannot be listed, so the calls are kept instead (`marks`).
const MARKS = /^native_(name_set|names_set|comment_write|inline_comment_write|bookmark_add|bookmark_remove|function_label)$/;
const MAX_NAMES = 5_000; // the most native_named_addresses_list answers

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const without = (list, others) => (list ?? []).filter((v) => !(others ?? []).includes(v));

/** How much there is in the engine; 0 = nothing has been done in it. */
export async function amount(run) {
  const [{ result: session }, { result: notes }] = await Promise.all([run("core_session_show", {}), run("core_investigation_show", {})]);
  return session.targets.length + session.evidence_records + session.unknowns + notes.revision;
}

/**
 * The investigation of an engine; `file` is used for the evidence. A part the engine cannot give is null. With `marks` also
 * the names and bookmarks somebody gave in the application itself.
 */
export async function read(run, file, { marks = false } = {}) {
  let problem = null;
  const part = (name) => run(name, {}).then(({ result }) => result, (err) => void (problem ??= err));
  const [session, notes, cursor] = await Promise.all([part("core_session_show"), part("core_investigation_show"), part("native_cursor_show")]);
  if (![session, notes, cursor].some(Boolean)) throw problem;
  const bookmarks = marks ? await listMarks(run, session?.targets ?? []) : [];
  try {
    await run("core_evidence_export", { path: file, overwrite: true });
    const bundle = JSON.parse(fs.readFileSync(file, "utf8"));
    const isNames = ({ operation, params }) => marks && operation === "native_named_addresses_list" && params.limit === MAX_NAMES;
    return {
      bundle: { ...bundle, records: bundle.records.filter((record) => !isNames(record)) },
      active: session?.active_target ?? null,
      targets: session?.targets ?? null,
      notes: notes ?? null,
      cursor: cursor?.address ?? null,
      marks: [...bundle.records.filter(isNames).flatMap((record) => namesSet(record, session?.targets ?? [])), ...bookmarks],
    };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

// Asks for the names of every target, and for its bookmarks. The answer with the names can be shortened, but the record it
// leaves in the evidence has all of them.
async function listMarks(run, targets) {
  const bookmarks = [];
  for (const { target_id: document } of targets) {
    await run("native_named_addresses_list", { document, limit: MAX_NAMES }).catch(() => {});
    await run("native_bookmarks_show", { document }).then(({ result }) => bookmarks.push(...result.bookmarks.map((b) => ["native_bookmark_add", { document, ...b }])), () => {});
  }
  return bookmarks;
}

// The names somebody gave, as a call; the record tells its target only by the content.
function namesSet({ subject, result }, targets) {
  const document = targets.find((t) => t.sha256 === subject.sha256)?.target_id;
  const names = Object.fromEntries(result.names.filter(({ kind }) => kind === "user").map(({ address, name }) => [address, name]));
  return document && Object.keys(names).length ? [["native_names_set", { document, names }]] : [];
}

// The application lists functions, strings and the like for its side panel by itself, with these arguments.
const isForPanel = ({ params }) => params?.limit === 2_000 && params.offset === 0;

/** What tells one investigation from another. */
export const fingerprint = ({ bundle, active, targets, notes, cursor }) => {
  const { updated, revision, stored_in, ...content } = notes ?? {};
  return JSON.stringify([bundle.records.filter((r) => !isForPanel(r)).map(({ id }) => id).sort(), bundle.unknowns, active, (targets ?? []).map((t) => t.target_id).sort(), content, cursor]);
};

export function save(file, { bundle, ...rest }, marks) {
  fs.writeFileSync(file, JSON.stringify({ ...bundle, [EXTRA]: { ...rest, marks } }));
}

const EMPTY = { bundle: { records: [], unknowns: [] }, active: null, targets: [], notes: null, cursor: null, marks: [] };

/** Can `wanted` be reached from `now` by adding and editing? Notes cannot be removed, and their ids are their order. */
export const isAhead = (now, wanted) =>
  !wanted.notes || !now.notes || (now.notes.hypotheses.every(({ claim }, i) => claim === wanted.notes.hypotheses[i]?.claim) && now.notes.findings.length <= wanted.notes.findings.length);

/** Brings an engine from `now` to `wanted`; returns what could not be done. */
export async function write(run, file, wanted, now = EMPTY) {
  const problems = [];
  const attempt = (what, name, args) => run(name, args).catch((err) => problems.push(`${what}: ${err.message}`) && null);

  if (wanted.targets) {
    const open = new Set((now.targets ?? []).map((t) => t.target_id));
    let active = now.active;
    for (const target of wanted.targets) {
      if (open.has(target.target_id)) continue;
      const answer = await attempt(target.path, "core_target_open", openArgs(target));
      if (answer) active = answer.result.target_id;
    }
    for (const id of open) if (!wanted.targets.some((t) => t.target_id === id)) await attempt(id, "core_target_close", { target_id: id });
    if (wanted.active && wanted.active !== active) await attempt("the active target", "core_target_select", { target_id: wanted.active });
  }

  await writeEvidence(attempt, file, wanted.bundle, now.bundle);
  if (wanted.notes) await writeNotes(attempt, wanted.notes, now.notes);
  for (const [name, args] of wanted.marks ?? []) await attempt("a name or comment", name, args);
  if (wanted.cursor && wanted.cursor !== now.cursor) await attempt("the cursor", "native_cursor_goto", { address: wanted.cursor });
  return problems;
}

const openArgs = ({ path, kind, raw }) => {
  if (raw) return { path, format: RAW, architecture: raw.architecture, entry_point: `0x${raw.entry_point.toString(16)}` };
  return kind === "dos-com" ? { path, format: "dos-com" } : { path };
};

async function writeEvidence(attempt, file, wanted, now) {
  const known = new Set(now.records.map(({ id }) => id));
  const unknowns = new Map(now.unknowns.map((u) => [u.id, u]));
  // A bundle lists the newest first, and an engine keeps the order in which it gets them.
  const records = wanted.records.filter(({ id }) => !known.has(id)).reverse();
  const added = wanted.unknowns.filter(({ id }) => !unknowns.has(id));
  if (records.length || added.length) {
    fs.writeFileSync(file, JSON.stringify({ ...wanted, records, unknowns: added }));
    await attempt("the evidence", "core_evidence_import", { path: file });
    fs.rmSync(file, { force: true });
  }
  for (const next of wanted.unknowns) {
    const before = unknowns.get(next.id);
    if (!before || same(before, next)) continue;
    const { status, severity, probes, evidence_for, evidence_against, resolution } = next;
    await attempt(`the unknown ${next.id}`, "core_unknown_edit", { unknown_id: next.id, based_on_revision: before.revision, status, severity, probes, evidence_for, evidence_against, resolution });
  }
}

async function writeNotes(attempt, wanted, now) {
  const { brief, plan = [], hypotheses = [], findings = [], handoff } = now ?? {};
  if (wanted.brief && !same(wanted.brief, brief)) await attempt("the brief", "core_brief_write", wanted.brief);
  if (!same(wanted.plan, plan)) await attempt("the plan", "core_plan_update", { steps: wanted.plan });
  for (const [i, { id, claim, prediction, status, supporting, contradicting, notes }] of wanted.hypotheses.entries()) {
    let before = hypotheses[i];
    if (!before) {
      await attempt(`the hypothesis ${id}`, "core_hypothesis_record", { claim, prediction, evidence_for: supporting, evidence_against: contradicting });
      before = { status: "testing", supporting, contradicting, notes: [] };
    }
    const change = { status, add_supporting_evidence_ids: without(supporting, before.supporting), add_contradicting_evidence_ids: without(contradicting, before.contradicting) };
    const added = without(notes, before.notes);
    if (status === before.status && !change.add_supporting_evidence_ids.length && !change.add_contradicting_evidence_ids.length && !added.length) continue;
    // One note per call.
    for (const note of added.length ? added : [undefined]) await attempt(`the hypothesis ${id}`, "core_hypothesis_update", { hypothesis_id: id, ...change, note });
  }
  for (const [i, { id, statement, evidence_ids, confidence }] of wanted.findings.entries()) {
    if (!findings[i]) await attempt(`the finding ${id}`, "core_finding_record", { statement, evidence_ids, confidence });
    else if (!same(findings[i], wanted.findings[i])) await attempt(`the finding ${id}`, "core_finding_edit", { finding_id: id, statement, evidence_ids, confidence });
  }
  if (wanted.handoff && wanted.handoff !== handoff) await attempt("the handoff", "core_handoff_write", { text: wanted.handoff });
}

/** Is there a name in `found`, marks from read(), that is not in `marks`? */
export function hasNewMarks(marks, found) {
  const known = JSON.stringify([...marks.values()]);
  return found.some(([, { name, names }]) => Object.values(names ?? { name }).some((value) => value && !known.includes(JSON.stringify(value))));
}

/**
 * Remembers in `marks` a call that set a name, a comment or a bookmark, as it can be made again; one for the same places
 * takes the place of the earlier one. `document()` answers the active target.
 */
export async function keepMark(marks, name, args, document) {
  if (!MARKS.test(name)) return;
  const call = { ...args, document: args.document ?? (await document()) };
  const { address, function: fn, names } = call;
  const key = JSON.stringify([name.replace(/_(add|remove)$/, ""), call.document, address ?? fn ?? Object.keys(names ?? {}).sort()]);
  marks.delete(key); // the order counts
  marks.set(key, [name, call]);
}

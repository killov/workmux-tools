// The fake of an application that only its own AI agent can drive, for agent.test.mjs: an engine with an investigation
// (the tools of Craft Anything that investigation.mjs needs) and the agent of its desktop program (fake-desktop.mjs --agent).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const BUDGET = 16_384; // the agent shortens longer results
const text = { type: "string" };
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = { readOnlyHint: true, idempotentHint: true };
const again = { readOnlyHint: false, idempotentHint: true };

// name -> [annotations, arguments, run(engine, args)]; a result with `operation` is evidence.
const TOOLS = {
  core_session_show: [read, {}, (e) => ({ active_target: e.active, evidence_records: e.records.length, unknowns: e.unknowns.length, targets: e.targets })],
  core_investigation_show: [read, {}, (e) => e.notes],
  native_cursor_show: [read, {}, (e) => ({ address: e.cursor, target_id: e.active })],
  native_cursor_goto: [{}, { address: text }, (e, { address }) => ({ address: (e.cursor = address) })],
  core_target_open: [{}, { path: text }, (e, { path: file }) => {
    const target = { target_id: `t_${path.basename(file)}`, path: file, kind: "text", raw: null, sha256: sha256(fs.readFileSync(file)) };
    if (!e.targets.some((t) => t.target_id === target.target_id)) e.targets.push(target);
    e.active = target.target_id;
    return target;
  }],
  core_target_select: [again, { target_id: text }, (e, { target_id: id }) => ({ active: (e.active = id) })],
  core_target_close: [{}, { target_id: text }, (e, { target_id: id }) => {
    e.targets = e.targets.filter((t) => t.target_id !== id);
    if (e.active === id) e.active = e.targets.at(-1)?.target_id ?? null;
    return {};
  }],
  // With `ms` it takes that long.
  core_brief_write: [{}, { question: text, ms: { type: "number" } }, async (e, { ms = 0, ...brief }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return e.note(() => (e.notes.brief = brief), e.notes);
  }],
  core_plan_update: [{}, { steps: { type: "array" } }, (e, { steps }) => e.note(() => (e.notes.plan = steps), {})],
  core_handoff_write: [{}, { text }, (e, { text: handoff }) => e.note(() => (e.notes.handoff = handoff), {})],
  core_hypothesis_record: [{}, { claim: text }, (e, { claim, prediction, evidence_for: supporting = [], evidence_against: contradicting = [] }) => {
    const id = `hyp_${e.notes.hypotheses.length + 1}`;
    return e.note(() => e.notes.hypotheses.push({ id, claim, prediction, supporting, contradicting, status: "testing", notes: [] }), { hypothesis_id: id });
  }],
  core_finding_record: [{}, { statement: text }, (e, { statement, evidence_ids, confidence = "observed" }) => {
    const id = `fnd_${e.notes.findings.length + 1}`;
    return e.note(() => e.notes.findings.push({ id, statement, evidence_ids, confidence }), { finding_id: id });
  }],
  core_unknown_add: [{}, { question: text }, (e, { question }) => {
    const unknown = { id: `unk_${question}`, question, revision: 1, status: "open", severity: "medium", probes: [], evidence_for: [], evidence_against: [] };
    e.unknowns.push(unknown);
    return unknown;
  }],
  core_evidence_show: [read, { evidence_id: text }, (e, { evidence_id: id }) => ({ records: e.records.filter((r) => r.id === id) })],
  core_evidence_export: [{}, { path: text }, (e, { path: file }) => {
    fs.writeFileSync(file, JSON.stringify({ records: e.records.toReversed(), unknowns: e.unknowns }));
    return { path: file };
  }],
  core_evidence_import: [{}, { path: text }, (e, { path: file }) => {
    const { records, unknowns } = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const record of records) e.keep(record);
    e.unknowns.push(...unknowns.filter((u) => !e.unknowns.some(({ id }) => id === u.id)));
    return {};
  }],
  native_name_set: [{}, { address: text, name: text }, (e, { address, name, document = e.active }) => ({ previous: e.name(document, address, name) })],
  native_names_set: [{}, { names: { type: "object" } }, (e, { names, document = e.active }) => {
    for (const [address, name] of Object.entries(names)) e.name(document, address, name);
    return {};
  }],
  native_named_addresses_list: [again, {}, (e, { document = e.active }) => ({ operation: true, names: Object.entries(e.names[document] ?? {}).map(([address, name]) => ({ address, name, kind: "user" })) })],
  native_bookmarks_show: [read, {}, () => ({ bookmarks: [] })],
  native_name_show: [again, { address: text }, (e, { address }) => ({ operation: true, name: e.names[e.active]?.[address] ?? "entry" })],
  // Longer than what the agent brings back whole.
  core_text_read: [again, { path: text }, (e, { path: file }) => ({ operation: true, text: fs.readFileSync(file, "utf8") })],
  formats_wait: [again, { ms: { type: "number" } }, async (e, { ms }) => {
    await new Promise((resolve) => setTimeout(resolve, ms));
    return { waited: ms };
  }],
  core_report_write: [{}, { path: text }, (e, { path: file }) => {
    fs.appendFileSync(file, `${e.notes.findings.map((f) => f.statement).join()}\n`);
    return { path: file };
  }],
  ui: [read, {}, () => ({})],
};

export const AGENT_TOOLS = Object.entries(TOOLS).map(([name, [annotations, properties]]) => ({ name, annotations, inputSchema: { type: "object", properties } }));

export class AgentEngine {
  records = [];
  unknowns = [];
  targets = [];
  active = null;
  cursor = null;
  names = {};
  notes = { brief: null, plan: [], hypotheses: [], findings: [], handoff: null, revision: 0 };

  keep(record) {
    if (!this.records.some(({ id }) => id === record.id)) this.records.push(record);
  }

  note(change, answer) {
    change();
    this.notes.revision++;
    return answer;
  }

  name(document, address, name) {
    const names = (this.names[document] ??= {});
    const previous = names[address] ?? null;
    names[address] = name;
    return previous;
  }

  /** The answer of a tool as the engine gives it: {"result"}, or a record of evidence. */
  async run(tool, args = {}) {
    if (!TOOLS[tool]) throw new Error(`No tool named ${tool}`);
    const { operation, ...result } = await TOOLS[tool][2](this, args);
    if (!operation) return { result };
    // As in the application, a record does not say for which target it was asked.
    const { document = this.active, ...params } = args;
    const subject = { sha256: this.targets.find((t) => t.target_id === document)?.sha256 };
    const record = { id: `ev_${sha256(JSON.stringify([tool, params, subject, result]))}`, operation: tool, params, subject, result };
    this.keep(record);
    return record;
  }
}

/** The agent of the desktop program: asks its model at `url`, runs the tools it is told to, and writes `log`. */
export class Agent {
  #groups = new Set(["core"]);
  #messages = [];
  #stop = null; // aborts the turn
  #last = null;
  draft = "";
  isDeaf = false;

  constructor({ url, engine, log, calls }) {
    Object.assign(this, { url, engine, log, calls });
  }

  type(typed) {
    this.draft += typed;
  }

  // Return does nothing while a turn runs.
  send() {
    if (this.isDeaf || this.#stop || !this.draft) return;
    this.#messages.push({ role: "user", content: this.draft });
    this.draft = "";
    this.#turn();
  }

  stop() {
    this.#stop?.abort();
  }

  /** The person chose another AI: what is sent goes elsewhere. */
  deafen() {
    this.isDeaf = true;
    this.stop();
  }

  /** The same question once more, as after a connection that broke; ends when the turn asks the next one. */
  async again() {
    await this.#ask(this.#last, new AbortController().signal).catch(() => {});
  }

  async #turn() {
    this.#stop = new AbortController();
    const { signal } = this.#stop;
    try {
      for (;;) {
        this.#last = { model: "bot", stream: true, messages: [...this.#messages], tools: this.#tools() };
        const { content, calls } = await this.#ask(this.#last, signal);
        this.#messages.push({ role: "assistant", content, ...(calls.length && { tool_calls: calls }) });
        if (!calls.length) break;
        for (const { id, function: fn } of calls) {
          this.#messages.push({ role: "tool", tool_call_id: id, content: signal.aborted ? "Not run: the user pressed stop." : await this.#run(fn.name, JSON.parse(fn.arguments)) });
        }
        if (signal.aborted) break;
      }
    } catch (err) {
      if (!signal.aborted) console.error(`agent: ${err.message}`);
    }
    fs.appendFileSync(this.log, "turn over\n");
    this.#stop = null;
  }

  #tools() {
    const tools = AGENT_TOOLS.filter(({ name }) => this.#groups.has(name.split("_")[0]));
    const fn = (name, parameters) => ({ type: "function", function: { name, parameters } });
    return [...tools.map((t) => fn(t.name, t.inputSchema)), fn("enable_toolset", { type: "object", properties: { toolset: { enum: ["native", "formats"] } } })];
  }

  async #ask(body, signal) {
    const res = await fetch(`${this.url}/chat/completions`, { method: "POST", body: JSON.stringify(body), signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let content = "";
    const calls = [];
    let rest = "";
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      const lines = (rest + chunk).split("\n\n");
      rest = lines.pop();
      for (const line of lines) {
        if (line === "data: [DONE]") continue;
        const { delta } = JSON.parse(line.slice("data: ".length)).choices[0];
        content += delta.content ?? "";
        calls.push(...(delta.tool_calls ?? []));
      }
    }
    return { content, calls };
  }

  async #run(name, args) {
    if (name === "enable_toolset") {
      this.#groups.add(args.toolset);
      return JSON.stringify({ enabled: args.toolset });
    }
    fs.appendFileSync(this.calls, `${name} ${JSON.stringify(args)}\n`);
    try {
      if (!this.#groups.has(name.split("_")[0])) throw new Error(`${name} is in the ${name.split("_")[0]} toolset, which isn't enabled.`);
      const answer = await this.engine.run(name, args);
      if (!answer.id) return JSON.stringify(answer).slice(0, BUDGET);
      const { id, operation, result } = answer;
      const long = JSON.stringify(result).length > BUDGET;
      return JSON.stringify({ evidence_id: id, operation, ...(long ? { result_preview: JSON.stringify(result).slice(0, 500) } : { result }) });
    } catch (err) {
      return JSON.stringify({ error: { message: err.message } });
    }
  }
}

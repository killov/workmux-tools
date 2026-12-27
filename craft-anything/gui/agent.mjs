// GENERATED from craft-common/gui/agent.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// The way into an application whose window no CLI can reach, but whose own AI agent works in it: this file stands in for
// the model of that agent. It serves an OpenAI-compatible endpoint on loopback, the agent asks it what to do next, and
// the answer is the calls of the bot. So they run in the window's own session, a person sees every step, and the agent
// brings the results back with its next question. While the bot has nothing to do, that question stays unanswered.
//
// The headless engine of the session stays next to the window and gets every call as well (the `machine`): the bot has
// the same answers as without a window, where the agent shortens them, and a crash of the window loses nothing. What a
// person does in the window is read from there and written into the machine (investigation.mjs).
//
// A call goes out once. When the agent asks again without its result, the bot learns that the outcome is not known.

import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import { CallToolResultSchema, ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";

import { QUERY_TIMEOUT_MS, resultJson } from "./documents.mjs";
import * as investigation from "./investigation.mjs";

const PING_MS = 500; // an unanswered question gets an empty piece of an answer this often, so that the application waits on
const CALM_MS = 1_000; // the mouse and the keyboard are free this long after a person's last input
const TURN_MS = 5_000; // the agent asks within this long after it was spoken to
const TURN_TRIES = 2;
const POLL_MS = 250;
const CHECK_MS = 20;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const MAX_MESSAGE = 2_000;
const GREETING = "The bot in WorkMux works through this panel; its steps show up here. To write to it, press Stop, type your message and send it.";
const START = "Let the WorkMux bot work here.";
const NOT_ENABLED = "which isn't enabled"; // the agent's refusal of a tool from a group it has not turned on

const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const errorResult = (text) => ({ content: [{ type: "text", text }], isError: true });
const textOf = ({ content }) => (typeof content === "string" ? content : (content ?? []).map((c) => c.text ?? "").join(""));
// The name of a tool mostly starts like its group: apple_plist_show, app_ledger_build in application.
const isGroupOf = (group, tool) => group.startsWith(tool.split("_")[0]);

// The model of the application's agent. It is given `name` and `log()`, `speak()` writes to the agent, which may be out of
// sight when it has worked before, `onAsk()` hears of every question, `isOver()` tells whether the agent's turn has ended
// since the last one, `onMessage()` gets what a person wrote and `onStop()` hears that the agent has to be started again
// after a person stopped it.
class Model {
  #server;
  #path = `/${randomBytes(24).toString("hex")}/v1`;
  #waiting = null; // the question that has no answer yet: { res, tools, groups, ping }
  #queue = []; // calls the agent has not got
  #sent = new Map(); // id -> call the agent has got and not brought back
  #changed = () => {};
  #stopped = false; // somebody stopped the agent, and nobody has started it again
  #asked = false; // the agent has worked before
  #working = false;
  #ended = null; // the error every call gets once the window has ended
  #heard = ""; // what a person wrote last, as long as the agent keeps asking about it

  constructor(host) {
    Object.assign(this, host);
  }

  async listen() {
    this.#server = http.createServer((req, res) =>
      this.#answer(req, res).catch((err) => {
        this.log(`the agent of the window sent something else than a question: ${err.message}`);
        res.destroy();
      }),
    );
    await new Promise((resolve, reject) => this.#server.once("error", reject).listen(0, "127.0.0.1", resolve));
    this.url = `http://127.0.0.1:${this.#server.address().port}${this.#path}`;
  }

  get isWaiting() {
    return Boolean(this.#waiting);
  }

  /** Runs a tool in the window; resolves to { text, isError }. */
  run(name, args, { signal, timeout } = {}) {
    return new Promise((resolve, reject) => {
      if (this.#ended) return reject(this.#ended);
      const call = { id: `call_${randomUUID().replaceAll("-", "")}`, name, args, tries: 0 };
      const finish = (settle) => (value) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", aborted);
        this.#queue = this.#queue.filter((c) => c !== call);
        settle(value);
      };
      call.resolve = finish(resolve);
      call.reject = finish(reject);
      const aborted = () => call.reject(signal.reason instanceof Error ? signal.reason : new McpError(ErrorCode.RequestTimeout, String(signal.reason)));
      const timer = timeout && setTimeout(() => call.reject(new McpError(ErrorCode.RequestTimeout, "Request timed out", { timeout })), timeout);
      if (signal?.aborted) return aborted();
      signal?.addEventListener("abort", aborted);
      this.#queue.push(call);
      this.#work();
    });
  }

  /** Makes the agent ask for something to do. */
  async start() {
    const isAgain = this.#stopped || this.#asked;
    if (this.#stopped) this.onStop();
    this.#stopped = false;
    for (let tries = TURN_TRIES; tries && !this.#waiting && !this.#ended; tries--) {
      await this.speak(START, isAgain);
      await this.#until(() => this.#waiting, TURN_MS);
    }
    return this.isWaiting;
  }

  /** Every call that has no result ends with `error`, and so does every later one. */
  end(error) {
    this.#ended = error;
    for (const call of [...this.#queue, ...this.#sent.values()]) call.reject(error);
    this.#sent.clear();
    this.#drop();
    this.#changed();
    this.#server.close();
    this.#server.closeAllConnections();
  }

  async #until(check, ms) {
    const end = Date.now() + ms;
    while (!check() && !this.#ended && Date.now() < end) {
      await Promise.race([delay(POLL_MS), new Promise((resolve) => (this.#changed = resolve))]);
    }
  }

  // Sends the calls out as long as there are any, and gets the agent back to work when somebody stopped it.
  async #work() {
    if (this.#working) return;
    this.#working = true;
    try {
      // Calls that come together go out together.
      await new Promise(setImmediate);
      while (!this.#ended && (this.#queue.length || this.#sent.size)) {
        if (this.#waiting) {
          if (this.#queue.length) this.#send();
        } else if ((!this.#sent.size || this.isOver()) && !(await this.start())) this.#giveUp();
        await this.#until(() => this.#waiting && this.#queue.length, POLL_MS);
      }
    } catch (err) {
      this.log(`cannot reach the agent of the window: ${err.message}`);
      this.#giveUp();
    } finally {
      this.#working = false;
    }
  }

  #giveUp() {
    if (this.#ended) return;
    const why = `The agent in the ${this.name} window does not take calls: a person stopped it, chose another AI in its panel, or has something else open there.`;
    for (const call of this.#queue) call.resolve({ text: `${why} Nothing was done. Ask them to write anything into the Agent panel with the AI "WorkMux", or to close the window, then repeat the call.`, isError: true });
    this.#lose([...this.#sent.values()], why);
  }

  #lose(calls, why) {
    for (const call of calls) {
      this.#sent.delete(call.id);
      call.resolve({ text: `${why} It is not known whether ${call.name} was done. Check it before you repeat the call.`, isError: true, isUnknown: true });
    }
  }

  // Everything that waits goes out in one answer; the agent runs it in this order.
  #send() {
    const { tools, groups } = this.#waiting;
    const calls = this.#queue.splice(0);
    const missing = calls.filter((c) => !tools.has(c.name));
    // Without a group that looks like the tool, or when that one was wrong, the agent turns on all of them.
    const isUnclear = missing.some((c) => c.tries || !groups.some((g) => isGroupOf(g, c.name)));
    const wanted = groups.filter((g) => missing.length && (isUnclear || missing.some((c) => isGroupOf(g, c.name))));
    for (const call of calls) {
      call.tries++;
      this.#sent.set(call.id, call);
    }
    const steps = [...wanted.map((toolset) => ({ id: `call_${randomUUID().replaceAll("-", "")}`, name: "enable_toolset", args: { toolset } })), ...calls];
    this.#drop({ tool_calls: steps.map(({ id, name, args }, index) => ({ index, id, type: "function", function: { name, arguments: JSON.stringify(args) } })) }, "tool_calls");
    this.#changed();
  }

  // Ends the open question, with an answer when there is one.
  #drop(delta, reason) {
    const question = this.#waiting;
    if (!question) return;
    this.#waiting = null;
    clearInterval(question.ping);
    if (!delta) return question.res.destroy();
    question.write(delta);
    question.write({}, reason);
    question.res.end("data: [DONE]\n\n");
  }

  async #answer(req, res) {
    const { pathname } = new URL(req.url, "http://localhost");
    if (!pathname.startsWith(`${this.#path}/`)) return res.writeHead(401).end();
    if (req.method === "GET" && pathname === `${this.#path}/models`) return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "bot", object: "model" }] }));
    if (req.method !== "POST" || pathname !== `${this.#path}/chat/completions`) return res.writeHead(404).end();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      if ((size += chunk.length) > MAX_BODY_BYTES) throw new Error("it is too long");
      chunks.push(chunk);
    }
    const { messages, tools } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (this.#ended) return res.destroy();
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    const write = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: "workmux", object: "chat.completion.chunk", model: "bot", choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (!tools?.length) {
      // The agent makes room in a long conversation and wants a summary of it.
      write({ role: "assistant", content: "The bot in WorkMux worked in this session; what it found is in the evidence and in the notes." });
      write({}, "stop");
      return res.end("data: [DONE]\n\n");
    }
    this.#stopped = false;
    this.#asked = true;
    this.onAsk();
    this.#settle(messages);
    this.#drop(); // asked again: the first question has nobody behind it
    const enable = tools.find((t) => t.function.name === "enable_toolset");
    const names = new Set(tools.map((t) => t.function.name));
    const question = { res, write, tools: names, groups: enable?.function.parameters?.properties?.toolset?.enum ?? [] };
    this.#waiting = question;
    write({ role: "assistant", content: messages.some((m) => m.role === "assistant") ? "" : GREETING });
    question.ping = setInterval(() => write({ content: "" }), PING_MS);
    res.on("close", () => {
      clearInterval(question.ping);
      if (this.#waiting !== question) return;
      this.#waiting = null;
      this.#stopped = true;
      this.#changed();
    });
    this.#changed();
  }

  // Takes what the agent brings: results of calls, and what a person wrote.
  #settle(messages) {
    for (const message of messages) {
      const call = message.role === "tool" && this.#sent.get(message.tool_call_id);
      if (!call) continue;
      this.#sent.delete(call.id);
      const text = textOf(message);
      const isError = text.startsWith('{"error":');
      if (isError && call.tries === 1 && text.includes(NOT_ENABLED)) this.#queue.push(call);
      else call.resolve({ text, isError: isError || text.startsWith("Not run:") });
    }
    this.#lose([...this.#sent.values()], `The agent in the ${this.name} window lost the call.`);
    const written = messages.slice(messages.findLastIndex((m) => m.role !== "user") + 1).map(textOf).join("\n").replaceAll(START, "").trim();
    // A question that is asked again has the same message, and what a person adds comes after it.
    const added = (written.startsWith(this.#heard) ? written.slice(this.#heard.length) : written).trim();
    this.#heard = written;
    if (added) this.onMessage(added.length > MAX_MESSAGE ? `${added.slice(0, MAX_MESSAGE)}…` : added);
  }
}

// Calls a tool of a headless engine and answers { id, result } of it.
const runOn = (client) => async (name, args) => {
  const result = await client.request({ method: "tools/call", params: { name, arguments: args } }, CallToolResultSchema, { timeout: QUERY_TIMEOUT_MS });
  return unpack(name, resultJson(result), result.isError);
};

// The answer of a tool: a piece of evidence with its id, or {"result"}.
function unpack(name, json, isError) {
  if (isError || !json) throw new Error(json?.error?.message ?? `${name} gave no answer`);
  return { id: json.id ?? json.evidence_id, result: json.result };
}

const marksOf = new WeakMap(); // backend -> the names, comments and bookmarks the bot set in it, see keepMark

/** Remembers a call that the headless `backend` has done. */
export function noteCall(backend, { name, arguments: args = {} }) {
  if (!marksOf.has(backend)) marksOf.set(backend, new Map());
  const document = async () => (await runOn(backend.client)("core_session_show", {})).result.active_target;
  return investigation.keepMark(marksOf.get(backend), name, args, document);
}

const documentState = (revision) => ({ path: null, name: "investigation", revision, dirty: revision > 0 });

/** What the window compares the document of `backend` by. */
export const inspect = async (backend) => backend.state?.() ?? documentState(await investigation.amount(runOn(backend.client)));

/** Writes the investigation of the headless `backend` into `file`. */
export async function save(backend, file) {
  investigation.save(file, await investigation.read(runOn(backend.client), file), [...(marksOf.get(backend)?.values() ?? [])]);
}

/**
 * Starts the application of `desktop` with the investigation of `machine`, a headless engine, and returns the backend that
 * works in it. The machine belongs to it until release().
 */
export async function startAgent({ gui, name, desktop, machine: first, host, workDir, onNote, lastInput }) {
  const { log } = host;
  const { outputs, log: logFile, turnOver } = gui.agent;
  const over = new RegExp(turnOver);
  const scratch = path.join(workDir, `.workmux-investigation-${randomUUID().slice(0, 8)}.json`); // the engines write nowhere else
  let machine = first;
  let changes = 0;
  let syncedAt = 0;
  let writing = Promise.resolve(); // the last call that changes the machine
  let running = 0; // calls of the bot
  let pulling = null;
  let isBehind = false; // the window may have done a call the machine knows nothing of
  let isReleased = false;
  let starting = null;

  // How many turns the agent has ended is in the application's log.
  const turns = () => {
    try {
      return fs.readFileSync(path.join(desktop.home, logFile), "utf8").split("\n").filter((line) => over.test(line)).length;
    } catch {
      return 0;
    }
  };
  let turnsBefore = 0;

  const model = new Model({
    name,
    log,
    async speak(text, isAgain) {
      while (Date.now() - lastInput() < CALM_MS) await delay(POLL_MS);
      await desktop.say(text, isAgain);
    },
    onAsk: () => (turnsBefore = turns()),
    isOver: () => turns() > turnsBefore,
    onMessage: (text) => onNote(`A person wrote to you in the Agent panel of the ${name} window: ${JSON.stringify(text)}`),
    onStop: () => onNote(`A person had pressed Stop in the Agent panel of the ${name} window before this call, which started the agent there again. Ask them why before you go on.`),
  });

  const inWindow = async (tool, args) => {
    const { text, isError } = await model.run(tool, args, { timeout: QUERY_TIMEOUT_MS });
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      // Shortened by the agent, or an error in words.
      if (isError) throw new Error(text);
    }
    return unpack(tool, json, isError);
  };

  // The machine ended by itself: a new one gets everything from the window.
  const watch = (engine) => {
    engine.client.onclose = () => {
      if (machine === engine) machine = null;
    };
    return engine;
  };
  watch(machine);
  if (!marksOf.has(first)) marksOf.set(first, new Map());
  const marks = marksOf.get(first);

  const report = (problems) => problems.forEach((problem) => log(`cannot take over a part of the investigation: ${problem}`));

  // A new machine with everything the window has, or with `seen` of it.
  async function replace(seen) {
    seen ??= await investigation.read(inWindow, scratch);
    const next = await host.startBackend();
    try {
      marksOf.set(next, marks);
      report(await investigation.write(runOn(next.client), scratch, { ...seen, marks: [...marks.values(), ...seen.marks] }));
      // The session went on with the old one, or without any.
      if (isReleased) throw new McpError(ErrorCode.ConnectionClosed, "Connection closed");
    } catch (err) {
      await close(next);
      throw err;
    }
    return (machine = watch(next));
  }

  const engine = async () => machine ?? (starting ??= replace().finally(() => (starting = null)));

  // Writes what the window has and the machine has not into the machine; true when there was something. `names`: also the
  // names and bookmarks a person gave. A call the machine knows nothing of can have set some as well.
  async function pull(names) {
    const started = Date.now();
    const run = runOn((await engine()).client);
    const seen = await investigation.read(inWindow, scratch, { marks: names || isBehind });
    const now = await investigation.read(run, scratch);
    if (investigation.isAhead(now, seen)) report(await investigation.write(run, scratch, seen, now));
    else {
      const old = machine;
      await replace(seen);
      await close(old);
    }
    const isNamed = investigation.hasNewMarks(marks, seen.marks);
    for (const [tool, args] of seen.marks) await investigation.keepMark(marks, tool, args);
    syncedAt = started;
    isBehind = false; // not before: when the window does not answer, the next one has to try again
    return isNamed || investigation.fingerprint(seen) !== investigation.fingerprint(now);
  }

  // One after another, in the order of the window: an engine runs what comes at once in any order.
  const inTurn = (step) => (writing = writing.catch(() => {}).then(step));

  // Compares the window and the machine while no call has reached only one of them.
  async function pullAlone(names) {
    while (pulling) await pulling;
    let done;
    pulling = new Promise((resolve) => (done = resolve));
    try {
      while (running) await delay(CHECK_MS);
      return await pull(names);
    } finally {
      pulling = null;
      done();
    }
  }

  async function request({ params }, schema, options) {
    const known = await listed();
    if (host.isHidden(params.name) || !known.has(params.name)) return errorResult(`${params.name} is not available.`);
    while (pulling) await pulling;
    running++;
    const { answer, isBehindBy } = await runInBoth(params, known.get(params.name), schema, options).finally(() => running--);
    if (!isBehindBy) return answer;
    // The window has done it, so its state counts. An answer that differs can depend on a name a person gave.
    try {
      await pullAlone(true);
      if (!isBehindBy.evidence) return answer;
      const { result } = await runOn((await engine()).client)("core_evidence_show", { evidence_id: isBehindBy.evidence });
      const [record] = result.records;
      return { content: [{ type: "text", text: JSON.stringify(record) }], structuredContent: record };
    } catch (err) {
      log(`cannot take over a result from the window: ${err.message}`);
      isBehind = true;
      return answer;
    }
  }

  // Runs a call in the window and in the machine; with `isBehindBy` the machine has yet to get what the window did.
  async function runInBoth(params, { readOnlyHint, idempotentHint }, schema, options) {
    const { name: tool, arguments: args = {} } = params;
    const isOutput = outputs.includes(tool);
    const used = await engine();
    const run = () => used.client.request({ method: "tools/call", params }, schema, options);
    // What changes nothing can run in both at once; anything else must not be done in the machine when the window refused it.
    const early = idempotentHint && !isOutput ? run().catch((err) => err) : null;
    const { text, isError, isUnknown } = await model.run(tool, args, options).catch((err) => {
      isBehind = true; // it goes on in the window
      throw err;
    });
    isBehind ||= Boolean(isUnknown);
    if (isError) return { answer: errorResult(text) };
    if (!readOnlyHint) changes++;
    // A plain value can name evidence as well.
    const evidence = text.startsWith('{"result":') ? undefined : text.match(/"evidence_id":"([^"]+)"/)?.[1];
    const answer = { content: [{ type: "text", text }], structuredContent: resultJson({ content: [{ text }] }) ?? undefined };
    if (isOutput) return { answer, isBehindBy: evidence && { evidence } };
    // A machine started again meanwhile has the call from the window already; this fails then, as `used` has ended.
    const full = await (early ?? inTurn(run).catch((err) => err));
    if (full instanceof Error || full.isError || (evidence && resultJson(full)?.id !== evidence)) return { answer, isBehindBy: { evidence } };
    await noteCall(used, params);
    return { answer: full };
  }

  let tools = null;
  async function listed() {
    if (tools) return tools;
    const found = new Map();
    let cursor;
    do {
      const page = await (await engine()).client.listTools(cursor ? { cursor } : {}, { timeout: QUERY_TIMEOUT_MS });
      for (const t of page.tools) found.set(t.name, t.annotations ?? {});
      cursor = page.nextCursor;
    } while (cursor);
    return (tools = found);
  }

  const forward = (method) => async (...args) => (await engine()).client[method](...args);
  const { client: start } = first;
  const backend = {
    client: {
      getServerVersion: () => start.getServerVersion(),
      getServerCapabilities: () => start.getServerCapabilities(),
      getInstructions: () => start.getInstructions(),
      listTools: forward("listTools"),
      listResources: forward("listResources"),
      readResource: forward("readResource"),
      request,
      close: async () => model.end(new McpError(ErrorCode.ConnectionClosed, "Connection closed")),
    },
    transport: {
      get pid() {
        return machine?.transport.pid;
      },
    },
    get machine() {
      return machine;
    },
    state: () => documentState(changes),
    /** Can the window have something the machine does not know? What a person started shows up within `stepMs`. */
    isAhead: (stepMs) => !running && (isBehind || lastInput() > syncedAt - stepMs),
    /** How long ago the two were the same, and whether the agent listens: asking it otherwise takes the person's keyboard. */
    age: () => Date.now() - syncedAt,
    isListening: () => model.isWaiting,
    /** Takes over what a person changed in the window, with `names` also the names and bookmarks they gave. */
    async sync({ names = false } = {}) {
      await engine();
      if (!isBehind && !lastInput()) return;
      const mayBeOwn = isBehind;
      if ((await pullAlone(names)) && !mayBeOwn) changes++;
    },
    /** The window is gone: every call in it ends. */
    abort: () => model.end(new McpError(ErrorCode.ConnectionClosed, "Connection closed")),
    /** Gives the machine back; null when it ended and the window with it. */
    release() {
      const left = machine;
      isReleased = true;
      if (left) left.client.onclose = undefined;
      machine = null;
      return left;
    },
  };

  try {
    const wanted = await investigation.read(runOn(first.client), scratch);
    changes = (await inspect(first)).revision;
    await model.listen();
    await desktop.start([], { url: model.url });
    if (!(await model.start())) throw new Error(`the agent of ${name} does not answer in its window`);
    if (changes) for (const problem of await investigation.write(inWindow, scratch, { ...wanted, marks: [...marks.values()] })) onNote(`Not everything is in the ${name} window: ${problem}.`);
    syncedAt = Date.now();
    return backend;
  } catch (err) {
    backend.abort();
    throw err;
  }
}

async function close(backend) {
  backend.client.onclose = undefined;
  await backend.client.close().catch(() => {});
}

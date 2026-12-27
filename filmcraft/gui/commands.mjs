// GENERATED from craft-common/gui/commands.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// Which commands of the application a tool call names. Most tools take them as the `id` or `command` of a step. An
// application with a command line also takes them as text (`gui.typed`), written with aliases and prefixes; `list` tells
// which ones there are. Some take a script (`gui.scripts`), a text with commands of its own.

// The JSON strings in `text`, and those inside them.
function quoted(text) {
  return (text.match(/"(?:[^"\\\n]|\\.)*"/g) ?? []).flatMap((literal) => {
    try {
      const value = JSON.parse(literal);
      return [value, ...quoted(value)];
    } catch {
      return []; // The application cannot read it either.
    }
  });
}

/** `ask(backend, params)` answers a tool call as JSON. */
export function createCommands({ gui, ask }) {
  const { typed } = gui;
  const ids = new Map(); // name or alias in lower case -> id
  const code = typed && new RegExp(typed.code, "i");

  /** The id behind a name as somebody types it: 'zoom, _.ZOOM and z are all zoom. */
  function resolve(name) {
    const plain = name.toLowerCase().replace(/^['_.]+/, "");
    // A form with a dash can be a command of its own.
    return ids.get(plain) ?? ids.get(plain.replace(/^[-_.]+/, "")) ?? plain;
  }

  const isSteps = (list) => Array.isArray(list) && list.every((step) => step && typeof step === "object");
  // A command can be a batch as well, with `steps` in its parameters.
  const nested = (step) => [step, ...(isSteps(step.params?.steps) ? step.params.steps.flatMap(nested) : [])];

  /** The commands of a call: a batch has them in `steps` or `commands`, any other call is one itself. */
  const steps = (args = {}) => ([args.steps, args.commands].find(isSteps) ?? [args]).flatMap(nested);

  /** The id a step names. An application with a command line takes it in any case, but neither aliases nor prefixes. */
  function stepName(step) {
    const id = step?.id ?? step?.command;
    return typed && typeof id === "string" ? id.toLowerCase() : id;
  }

  const scriptOf = (id, params) => [params?.[gui.scripts?.[id]]].filter((text) => typeof text === "string");
  // A command can run another one with its parameters, at any depth.
  const scriptsIn = (node) => (node && typeof node === "object" ? [...scriptOf(stepName(node), node.params), ...Object.values(node).flatMap(scriptsIn)] : []);
  const scripts = ({ name, arguments: args }) => [...scriptOf(name, args), ...scriptsIn(args)];

  const textOf = ({ name, arguments: args }) => args?.[typed?.tools[name]] ?? "";

  return {
    /** Learns the aliases from an engine; later calls do nothing. */
    async learn(backend) {
      if (!typed || ids.size) return;
      for (const { id, aliases = [] } of await ask(backend, typed.list)) for (const name of [...aliases, id]) ids.set(name.toLowerCase(), id);
    },
    steps,
    stepName,
    /** Every word of the scripts in a call that can be a command, also of a script inside a script. */
    scriptWords: (params) => scripts(params).flatMap((text) => text.match(/[\w.-]+/g) ?? []),
    /** Every text in quotes in the scripts of a call. */
    scriptTexts: (params) => scripts(params).flatMap(quoted),
    /** Does this call go to the command line, where a running command would take it for its input? */
    isTyped: ({ name }) => Boolean(typed && name in typed.tools),
    /** Every word of the text that can be a command; words that are input for one count too. */
    words: (params) => textOf(params).split(/[\s"()]+/).filter(Boolean).map(resolve),
    /** Does the text hold a program or a file name, which only the machine can take? */
    hasCode: (params) => Boolean(code?.test(textOf(params))),
  };
}

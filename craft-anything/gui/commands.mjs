// GENERATED from craft-common/gui/commands.mjs by craft-common/sync.mjs — do not edit, run the sync instead.
// Which commands of the application a tool call names. Most tools take them as the `id` or `command` of a step. An
// application with a command line also takes them as text (`gui.typed`), written with aliases and prefixes; `list` tells
// which ones there are.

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

  const textOf = ({ name, arguments: args }) => args?.[typed?.tools[name]] ?? "";

  return {
    /** Learns the aliases from an engine; later calls do nothing. */
    async learn(backend) {
      if (!typed || ids.size) return;
      for (const { id, aliases = [] } of await ask(backend, typed.list)) for (const name of [...aliases, id]) ids.set(name.toLowerCase(), id);
    },
    /** The commands of a call: a batch has them in `steps` or `commands`, any other call is one itself. */
    steps: (args = {}) => [args.steps, args.commands].find((list) => Array.isArray(list) && list.every((step) => step && typeof step === "object")) ?? [args],
    /** The id a step names. An application with a command line takes it in any case, but neither aliases nor prefixes. */
    stepName(step) {
      const id = step?.id ?? step?.command;
      return typed && typeof id === "string" ? id.toLowerCase() : id;
    },
    /** Does this call go to the command line, where a running command would take it for its input? */
    isTyped: ({ name }) => Boolean(typed && name in typed.tools),
    /** Every word of the text that can be a command; words that are input for one count too. */
    words: (params) => textOf(params).split(/[\s"()]+/).filter(Boolean).map(resolve),
    /** Does the text hold a program or a file name, which only the machine can take? */
    hasCode: (params) => Boolean(code?.test(textOf(params))),
  };
}

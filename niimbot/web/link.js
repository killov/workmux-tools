// The WebSocket to the plugin: requests with a reply, messages, and a new connection when it breaks.

const RETRY_MS = [500, 1000, 2000, 5000];

/** `onOpen()` runs after every (re)connection, `onMessage(message)` gets what is not a reply. */
export function createLink({ onOpen, onMessage, onClose }) {
  let ws = null;
  let attempts = 0;
  let ids = 0;
  const waiting = new Map(); // id -> { resolve, reject }

  const address = new URL("page", document.baseURI);
  address.protocol = address.protocol.replace("http", "ws");

  function connect() {
    ws = new WebSocket(address);
    ws.onopen = () => {
      attempts = 0;
      onOpen();
    };
    ws.onmessage = ({ data }) => {
      const message = JSON.parse(data);
      if (message.type !== "reply") return onMessage(message);
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.ok) resolve(message);
      else reject(Object.assign(new Error(message.error), { reply: message }));
    };
    ws.onclose = () => {
      for (const { reject } of waiting.values()) reject(new Error("The connection to WorkMux was lost."));
      waiting.clear();
      onClose();
      setTimeout(connect, RETRY_MS[Math.min(attempts++, RETRY_MS.length - 1)]);
    };
  }
  connect();

  const isOpen = () => ws.readyState === WebSocket.OPEN;
  /** Sends without waiting; false when there is no connection. */
  function tell(message) {
    if (!isOpen()) return false;
    ws.send(JSON.stringify(message));
    return true;
  }

  return {
    isOpen,
    tell,
    /** Resolves with the reply, rejects with an error that has it as `reply` (none when the connection broke). */
    ask: (message) =>
      new Promise((resolve, reject) => {
        const id = ++ids;
        if (tell({ ...message, id })) waiting.set(id, { resolve, reject });
        else reject(new Error("There is no connection to WorkMux now; try it again in a moment."));
      }),
  };
}

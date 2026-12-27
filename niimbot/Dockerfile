# WorkMux plugin: label design and printing on NIIMBOT printers behind a streamable HTTP MCP endpoint.

# --- Stage 1: npm dependencies (the canvas comes as a prebuilt package per architecture, pinned by the lockfile) ---
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund

# --- Stage 2: runtime ---------------------------------------------------------------------------------------
FROM node:22-bookworm-slim

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends tini; \
    rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json *.mjs ./
COPY web ./web
# Fails the build when the canvas or a font is missing for this architecture.
RUN node -e "import('/app/render.mjs').then(async ({ renderLabel }) => { const { parseLabel } = await import('/app/label.mjs'); await renderLabel(parseLabel({ width: 40, height: 30, elements: [{ type: 'text', text: 'ok', x: 1, y: 1, w: 20, h: 10 }] }), {}); })"

RUN mkdir -p /work && chown node:node /work
ENV NODE_ENV=production \
    WORK_DIR=/work \
    PORT=8080 \
    UI_PORT=8081
USER node
WORKDIR /work
EXPOSE 8080 8081

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# tini forwards SIGTERM to node (-s: also when it is not PID 1).
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/app/server.mjs"]

# GENERATED from craft-common/Dockerfile.in by craft-common/sync.mjs — do not edit, change craft.json and run the sync.
# WorkMux plugin: EffectCraft headless (effectcraft-cli mcp) behind a streamable HTTP MCP endpoint.

# --- Stage 1: fetch effectcraft-cli from the pinned GitHub release, verify it, build the meminfo shim -
FROM debian:bookworm-slim AS craft
ARG APP=effectcraft
ARG REPO=storytold/effectcraft
ARG VERSION=0.25.1
# SHA256 of <app>-<version>-linux-<arch>.deb, from the release's SHA256SUMS.txt
ARG SHA256_X86_64=78a52997f898fee7cd81e50d5768348b023b6b267d6946497d90e57cd9b62ebe
ARG SHA256_AARCH64=b00f252832557db9d217dd5fb7a664b52482483786a35ab7d6cbf68ac8c72e53
ARG TARGETARCH
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gcc libc6-dev; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) arch=x86_64;  sha="$SHA256_X86_64" ;; \
      arm64) arch=aarch64; sha="$SHA256_AARCH64" ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/app.deb \
      "https://github.com/${REPO}/releases/download/v${VERSION}/${APP}-${VERSION}-linux-${arch}.deb"; \
    echo "${sha}  /tmp/app.deb" | sha256sum -c -; \
    # Only the headless CLI is needed, not the desktop app and its X/Wayland/GPU libraries.
    mkdir -p /out; \
    dpkg-deb --fsys-tarfile /tmp/app.deb | tar -x -C /out "./usr/bin/${APP}-cli" "./usr/share/doc/${APP}"; \
    # The window (gui/) also needs the desktop app.
    dpkg-deb --fsys-tarfile /tmp/app.deb | tar -x -C /out "./usr/bin/${APP}"; \
    "/out/usr/bin/${APP}-cli" --version
COPY meminfo.c /tmp/
RUN mkdir -p /out/usr/lib && gcc -O2 -Wall -shared -fPIC -o /out/usr/lib/craft-meminfo.so /tmp/meminfo.c -ldl
# The app compiled for the browser: static files, the same for every architecture. SHA256 of <app>-web-<version>.zip.
ARG WEB_SHA256=0c11cb4f720d71a0d71e172aac21c6ccbf172d304fd64b1b400b425ee82e4f02
RUN set -eux; \
    apt-get install -y --no-install-recommends unzip; \
    curl -fsSL -o /tmp/web.zip \
      "https://github.com/${REPO}/releases/download/v${VERSION}/${APP}-web-${VERSION}.zip"; \
    echo "${WEB_SHA256}  /tmp/web.zip" | sha256sum -c -; \
    unzip -q /tmp/web.zip -d /tmp/web; \
    mkdir -p /out/usr/share/craft-web "/out/usr/share/doc/${APP}-web"; \
    cd "/tmp/web/${APP}-web-${VERSION}"; \
    mv LICENSE* NOTICE "/out/usr/share/doc/${APP}-web/"; \
    rm -f README.md HOSTING.md _headers .htaccess; \
    # Only the compressed files stay, the window sends them as they are.
    find . -type f \( -name '*.wasm' -o -name '*.js' \) -exec gzip -9 {} +; \
    cp -r . /out/usr/share/craft-web/; \
    chmod -R a+rX /out/usr/share/craft-web "/out/usr/share/doc/${APP}-web"

# --- Stage 2: runtime ---------------------------------------------------------------------------
FROM node:22-bookworm-slim

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends tini; \
    rm -rf /var/lib/apt/lists/*

# What the window needs: X server, window manager, dialogs, software Vulkan, sound. Nothing of it runs without a window.
COPY gui/install.sh /tmp/
RUN sh /tmp/install.sh && rm /tmp/install.sh

# The CLI, its licence files (/usr/bin/<app>-cli, /usr/share/doc/<app>) and the MemTotal shim (see meminfo.c).
COPY --from=craft /out/usr/ /usr/
RUN echo /usr/lib/craft-meminfo.so > /etc/ld.so.preload

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.mjs craft.json ./
COPY gui/ ./gui/
RUN npm ci --prefix gui --omit=dev --no-audit --no-fund && npm cache clean --force

RUN mkdir -p /work && chown node:node /work
ENV NODE_ENV=production \
    WORK_DIR=/work \
    PORT=8080
USER node
WORKDIR /work
EXPOSE 8080
EXPOSE 8081

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# tini forwards SIGTERM to node and reaps the <app>-cli children (-s: also when it is not PID 1).
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/app/server.mjs"]

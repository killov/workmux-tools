# WorkMux plugin: OrcaSlicer CLI and Bambu Lab LAN printing behind a streamable HTTP MCP endpoint.

# --- Stage 1: fetch the OrcaSlicer AppImage, verify its checksum and unpack it (no FUSE in containers) ------
FROM ubuntu:24.04 AS orca
ARG ORCA_VERSION=2.5.3
# SHA256 of OrcaSlicer_Linux_AppImage_Ubuntu2404[_aarch64]_V<version>.AppImage (the release's asset digests)
ARG ORCA_SHA256_X86_64=9f267beb0d6264d0326c888616d2a5a81461acb847de1c44a5a3178b3049b89a
ARG ORCA_SHA256_AARCH64=c81ccb6553e92d138d3a67e887029cf82f7f68c44df7a6c9fea9eb0675f53810
ARG TARGETARCH
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) f="OrcaSlicer_Linux_AppImage_Ubuntu2404_V${ORCA_VERSION}.AppImage";         sha="$ORCA_SHA256_X86_64" ;; \
      arm64) f="OrcaSlicer_Linux_AppImage_Ubuntu2404_aarch64_V${ORCA_VERSION}.AppImage"; sha="$ORCA_SHA256_AARCH64" ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/orca.AppImage "https://github.com/OrcaSlicer/OrcaSlicer/releases/download/v${ORCA_VERSION}/$f"; \
    echo "${sha}  /tmp/orca.AppImage" | sha256sum -c -; \
    chmod 0755 /tmp/orca.AppImage; \
    cd /tmp; \
    ./orca.AppImage --appimage-extract >/dev/null; \
    # The server reads only the English HMS tables; the other languages are ~100 MB.
    find squashfs-root/resources/hms -maxdepth 1 -name 'hms_*.json' ! -name 'hms_en_*' ! -name 'hms_action_*' -delete; \
    mv squashfs-root /out; \
    chmod -R a+rX /out

# --- Stage 2: npm dependencies --------------------------------------------------------------------------
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# --- Stage 3: runtime (Ubuntu 24.04: the AppImage is built against its libraries) --------------------------
FROM ubuntu:24.04

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      ca-certificates tini xvfb xauth \
      libgtk-3-0t64 libwebkit2gtk-4.1-0 libsecret-1-0 libsoup-3.0-0 libdbus-1-3 libsm6 libice6 \
      libgl1 libegl1 libopengl0 libglx-mesa0 libgl1-mesa-dri libwayland-egl1 \
      libgstreamer1.0-0 libgstreamer-plugins-base1.0-0; \
    rm -rf /var/lib/apt/lists/*; \
    # The runtime user is `node` with uid 1000, as in the node images; Ubuntu's own uid-1000 user goes.
    userdel -r ubuntu; \
    useradd -m -u 1000 -s /bin/sh node

COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=orca /out /opt/orca
# OrcaSlicer renders the plate preview through OpenGL, so it runs on a virtual X display.
RUN set -eux; \
    printf '#!/bin/sh\nexec xvfb-run -a -s "-screen 0 1280x1024x24 -nolisten tcp" /opt/orca/AppRun "$@"\n' > /usr/local/bin/orca-slicer; \
    chmod 0755 /usr/local/bin/orca-slicer; \
    /opt/orca/AppRun --help | head -n 1 | grep -q OrcaSlicer; \
    node --version

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json server.mjs lib.mjs ./

RUN mkdir -p /work && chown node:node /work
ENV NODE_ENV=production \
    WORK_DIR=/work \
    PORT=8080 \
    ORCA_BIN=/usr/local/bin/orca-slicer \
    ORCA_DIR=/opt/orca
USER node
WORKDIR /work
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# tini forwards SIGTERM to node and reaps OrcaSlicer and Xvfb (-s: also when it is not PID 1).
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/app/server.mjs"]

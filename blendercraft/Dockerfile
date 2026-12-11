# WorkMux plugin: headless Blender (blender -b) behind a streamable HTTP MCP endpoint.

# --- Stage 1: fetch the Blender LTS release and verify its checksum ------------------------------
FROM debian:bookworm-slim AS blender
ARG BLENDER_VERSION=4.5.17
# SHA256 of blender-<version>-linux-x64.tar.xz, from the release's blender-<version>.sha256
ARG BLENDER_SHA256_X64=b7d09d1aa7c346fed1e56390e815dbf1589d47324734fbad9e2007fe75ca0b8d
ARG TARGETARCH
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    case "${TARGETARCH:-$(dpkg --print-architecture)}" in \
      amd64) sha="$BLENDER_SHA256_X64" ;; \
      arm64) echo "Blender publishes official Linux builds for x64 only; build this plugin on amd64" >&2; exit 1 ;; \
      *) echo "unsupported architecture ${TARGETARCH}" >&2; exit 1 ;; \
    esac; \
    f="blender-${BLENDER_VERSION}-linux-x64.tar.xz"; \
    curl -fsSL -o "/tmp/$f" "https://download.blender.org/release/Blender${BLENDER_VERSION%.*}/$f"; \
    echo "${sha}  /tmp/$f" | sha256sum -c -; \
    mkdir -p /opt/blender; \
    tar -xJf "/tmp/$f" -C /opt/blender --strip-components=1; \
    rm "/tmp/$f"

# --- Stage 2: runtime (Blender's bundled libraries need only glibc and the X11/GL client libraries) ---
FROM node:22-bookworm-slim

RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends \
      tini xvfb xauth \
      libgl1 libegl1 libopengl0 libglx-mesa0 libgl1-mesa-dri \
      libx11-6 libxext6 libxrender1 libxfixes3 libxi6 libxxf86vm1 libxkbcommon0 libsm6 libice6 libxt6; \
    rm -rf /var/lib/apt/lists/*

COPY --from=blender /opt/blender /opt/blender
# Workbench and EEVEE need an OpenGL context even in background mode: Blender runs on a virtual X display, where
# Mesa (llvmpipe) provides one without a GPU. Cycles on CUDA/OptiX does not use it.
RUN set -eux; \
    printf '#!/bin/sh\nexec xvfb-run -a -s "-screen 0 1280x1024x24 -nolisten tcp" /opt/blender/blender "$@"\n' > /usr/local/bin/blender-run; \
    chmod 0755 /usr/local/bin/blender-run; \
    /opt/blender/blender -b --factory-startup --version | head -n 1 | grep -q '^Blender '

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY server.mjs lib.mjs driver.py device.py ./

RUN mkdir -p /work && chown node:node /work
ENV NODE_ENV=production \
    WORK_DIR=/work \
    PORT=8080 \
    BLENDER_BIN=/usr/local/bin/blender-run \
    BLENDER_CALL_TIMEOUT_SECONDS=600 \
    NVIDIA_DRIVER_CAPABILITIES=compute,utility,graphics
USER node
WORKDIR /work
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]

# tini forwards SIGTERM to node and reaps Blender and Xvfb (-s: also when it is not PID 1).
ENTRYPOINT ["/usr/bin/tini", "-s", "--"]
CMD ["node", "/app/server.mjs"]

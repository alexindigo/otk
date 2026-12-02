# SPDX-License-Identifier: LGPL-3.0-only
FROM docker.io/denoland/deno:2.9.6@sha256:2014dc167ece617ef7e7ba40631ac2234c59e75ce693e7cc2dc2602b3c87859d AS deno
FROM docker.io/library/debian:13-slim
COPY --from=deno /usr/bin/deno /usr/local/bin/deno
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/visual/chromium DENO_DIR=/opt/visual/deno
WORKDIR /opt/visual
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl xz-utils unzip python3 git \
    fonts-liberation=1:2.1.5-3 fonts-noto-color-emoji=2.051-0+deb13u1 libfreetype6=2.13.3+dfsg-1+deb13u2 \
    && curl -fsSLo node.tar.xz https://nodejs.org/dist/v24.22.2/node-v24.22.2-linux-x64.tar.xz \
    && echo '48cc0e21e048790e54c0cf5749c2725005313d652651c40b7a21feb9697aaf75  node.tar.xz' | sha256sum -c \
    && tar -xJf node.tar.xz -C /usr/local --strip-components=1 && rm node.tar.xz \
    && curl -fsSLo native.tar.gz https://github.com/anomalyco/opencode/releases/download/v2.2.6/opencode-linux-x64.tar.gz \
    && echo '08bb21d6326ce740d91cce7ebe88a6536933f6e1e30353b91a06b01f25da306c  native.tar.gz' | sha256sum -c \
    && tar -xzf native.tar.gz -C /usr/local/bin opencode \
    && echo '50503d24577fa4117a7c95ee85b2cd679606a87eacf20ca54ed5db5c9e1cf895  /usr/local/bin/opencode' | sha256sum -c \
    && rm native.tar.gz
COPY tests/browser/package.json tests/browser/package-lock.json ./browser/
RUN npm --prefix browser ci && node browser/node_modules/playwright/cli.js install --with-deps chromium \
    && rm -rf /var/lib/apt/lists/*
COPY deno.json deno.lock ./seed/
COPY packages/ ./seed/packages/
COPY web/ ./seed/web/
COPY core/ ./seed/core/
COPY defaults/ ./seed/defaults/
COPY packaging/ ./seed/packaging/
COPY scripts/ ./seed/scripts/
COPY tests/ ./seed/tests/
COPY application.ts main.ts harness-selection.ts ./seed/
RUN cd seed && deno install --frozen && deno cache --frozen tests/support/fixture-controller.ts scripts/tests/browser.ts npm:vite@8.2.0 \
    && deno task pty:fetch x86_64-unknown-linux-gnu && mv build ../build && rm -rf /opt/visual/seed

# syntax=docker/dockerfile:1
FROM node:22.20.0-bookworm-slim AS deps

WORKDIR /app
ENV NODE_ENV=production \
    ONNXRUNTIME_NODE_INSTALL=skip

COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force

FROM node:22.20.0-bookworm-slim AS runtime

ENV NODE_ENV=production \
    ONNXRUNTIME_NODE_INSTALL=skip \
    PORT=5190 \
    HOST=0.0.0.0 \
    CHROME_PATH=/usr/bin/chromium \
    SEMANTIC_MODEL_PATH=/opt/sc-models \
    SEMANTIC_ALLOW_DOWNLOAD=0 \
    SKILLS_CATCH_DATA_DIR=/app/data

# Chromium is needed for X / Reddit / post-metrics browser crawlers.
# When running as non-root inside a container with default seccomp/namespace limits,
# pass -e CHROME_NO_SANDBOX=1 if Chromium sandbox cannot initialize.
RUN apt-get update \
    && apt-get install -y --no-install-recommends chromium ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY scripts/fetch-semantic-model.mjs ./scripts/fetch-semantic-model.mjs

# Pre-fetch the pinned ONNX embedding model outside the data volume so mounting
# a fresh volume at /app/data never hides the local model files.
RUN SEMANTIC_MODEL_PATH=/opt/sc-models SKILLS_CATCH_DATA_DIR=/tmp/sc-model-dl \
    node scripts/fetch-semantic-model.mjs \
    && rm -rf /tmp/sc-model-dl \
    && mkdir -p /app/data \
    && chown -R node:node /app /opt/sc-models

USER node
VOLUME ["/app/data"]
EXPOSE 5190

# Production startup enforces ADMIN_TOKEN (>=32 chars), ALLOW_LOCAL_ADMIN=0 and
# PUBLIC_ORIGIN (when HOST is non-loopback). Pass them via docker run -e or env_file.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 5190) + '/api/health').then(r => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1))"

CMD ["node", "src/server.mjs"]

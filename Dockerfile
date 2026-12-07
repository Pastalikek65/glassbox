# Stage 1: Deterministic build using Bun lockfile (no runtime deps needed in final image)
FROM oven/bun:1-slim AS builder
WORKDIR /app

COPY package.json bun.lock ./
RUN bun install --frozen-lockfile

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY web ./web
RUN bun --bun run build

# Stage 2: Minimal non-root Node.js 22 runtime (built-in node:sqlite + FTS5)
FROM node:22-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV PORT=4318

COPY --from=builder --chown=node:node /app/package.json ./package.json
COPY --from=builder --chown=node:node /app/dist ./dist
COPY --chown=node:node examples ./examples

RUN mkdir -p /data && chown -R node:node /data

USER node
EXPOSE 4318
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || '4318') + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "dist/cli/index.js", "start", "--host", "0.0.0.0", "--port", "4318", "--db", "/data/glassbox.db"]

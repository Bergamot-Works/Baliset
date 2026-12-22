# Build from the workspace root: docker build -f apps/ingest/Dockerfile .
# The base image is pinned by digest. Change both FROM lines together.
FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS build
WORKDIR /repo
COPY . .
# Node 26 has no Corepack. The version comes from `packageManager` in package.json.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
RUN pnpm install --frozen-lockfile --filter "@baliset/ingest..."
RUN pnpm --filter @baliset/ingest exec tsx build.ts

FROM node:26-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001
WORKDIR /app
COPY --from=build /repo/apps/ingest/dist ./
COPY LICENSE NOTICE ./
USER node
EXPOSE 3001
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "const { HOST, PORT } = process.env; const host = HOST === '0.0.0.0' ? '127.0.0.1' : HOST === '::' ? '::1' : HOST; fetch(`http://${host.includes(':') ? `[${host}]` : host}:${PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--enable-source-maps", "main.mjs"]

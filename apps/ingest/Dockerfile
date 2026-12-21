# Build from the workspace root: docker build -f apps/ingest/Dockerfile .
FROM node:26-slim AS build
WORKDIR /repo
COPY . .
# Node 26 has no Corepack. The version comes from `packageManager` in package.json.
RUN npm install -g "$(node -p "require('./package.json').packageManager.split('+')[0]")"
RUN pnpm install --frozen-lockfile --filter "@baliset/ingest..."
RUN pnpm --filter @baliset/ingest exec tsx build.ts

FROM node:26-slim
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001
WORKDIR /app
COPY --from=build /repo/apps/ingest/dist ./
COPY LICENSE NOTICE ./
USER node
EXPOSE 3001
HEALTHCHECK --interval=5s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.PORT}/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "--enable-source-maps", "main.mjs"]

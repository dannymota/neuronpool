FROM node:22-bookworm-slim AS build
WORKDIR /app
ENV WRANGLER_SEND_METRICS=false CI=1
COPY . .
RUN npm ci --no-audit --no-fund
RUN npx wrangler deploy --dry-run --outdir dist/worker
RUN mkdir /runtime && cd /runtime && npm init -y >/dev/null && npm install --no-audit --no-fund --save-exact "wrangler@$(node -p "require('/app/node_modules/wrangler/package.json').version")" "miniflare@$(node -p "require('/app/node_modules/miniflare/package.json').version")"

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production WRANGLER_SEND_METRICS=false DATA_DIR=/data PORT=8787
COPY --from=build /runtime/node_modules ./node_modules
COPY --from=build /app/dist/worker ./dist/worker
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY apps/coordinator/migrations ./apps/coordinator/migrations
COPY deploy/backup.mjs deploy/front.mjs deploy/server.mjs deploy/settings.mjs deploy/start.mjs deploy/tidy.mjs ./deploy/
COPY wrangler.jsonc LICENSE THIRD_PARTY_NOTICES.md ./
RUN mkdir /data && chown node:node /data
USER node
VOLUME ["/data"]
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "deploy/server.mjs"]

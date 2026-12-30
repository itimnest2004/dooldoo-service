# Dooldoo Service: check = ด่าน CI (ไม่ต่อฐานข้อมูล ไม่มี secret) · runtime = image ที่รันจริง
FROM node:24.13.0-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS check
COPY . .
RUN npm run typecheck && npm run build && npm audit --audit-level=high

FROM deps AS ui
COPY . .
RUN npm run build

FROM node:24.13.0-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production PORT=3100
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force >/dev/null 2>&1
COPY src src
COPY --from=ui /app/ui/dist ui/dist
USER node
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=4 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "--env-file-if-exists=.env", "src/start.ts", "production"]

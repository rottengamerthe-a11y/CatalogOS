FROM node:20-slim AS builder
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN npm ci

COPY tsconfig*.json ./
COPY packages/shared packages/shared
COPY apps/web apps/web

RUN npm run build -w @catalogos/web

FROM node:20-slim AS runtime
WORKDIR /app

COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json

RUN npm ci --omit=dev && npm cache clean --force

COPY tsconfig*.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY supabase/migrations supabase/migrations
COPY --from=builder /app/apps/web/dist apps/web/dist

RUN mkdir -p /app/apps/api/.var && chown -R node:node /app

USER node

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV MIGRATIONS_DIR=/app/supabase/migrations
ENV WEB_DIST_DIR=/app/apps/web/dist

EXPOSE 4000

CMD ["npm", "--workspace=@catalogos/api", "run", "start"]

# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
RUN npm ci
COPY tsconfig*.json ./
COPY src ./src
COPY web ./web
COPY example ./example
RUN npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim AS base
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/package.json ./
COPY --from=build --chown=node:node /app/dist/src ./dist/src
USER node

FROM base AS runner
COPY --from=build --chown=node:node /app/dist/example ./dist/example
ENTRYPOINT ["node","dist/src/worker.js"]

FROM base AS console
COPY --from=build --chown=node:node /app/dist/web ./dist/web
ENV HOST=0.0.0.0
EXPOSE 3000
ENTRYPOINT ["node","dist/src/cli.js"]
CMD ["serve"]

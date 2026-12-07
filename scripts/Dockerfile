# syntax=docker/dockerfile:1
# Tools image: the smoke test and the load generator. Build from the repository root:
#   docker build -f scripts/Dockerfile -t cloudfriend-tools .
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json tsconfig.json tsconfig.base.json ./
COPY packages ./packages
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages ./packages
COPY scripts ./scripts
USER node
CMD ["node", "scripts/loadgen.mjs"]

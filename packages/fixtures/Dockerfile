# syntax=docker/dockerfile:1
# Cloudfriend fixture origin used as the sample upstream. Build from the repository root:
#   docker build -f packages/fixtures/Dockerfile -t cloudfriend-fixtures .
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
USER node
EXPOSE 9000
CMD ["node", "packages/fixtures/dist/bin.js"]

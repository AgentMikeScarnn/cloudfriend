# syntax=docker/dockerfile:1
# Cloudfriend DoH and DoT resolver. Build from the repository root:
#   docker build -f packages/dns/Dockerfile -t cloudfriend-dns .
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
EXPOSE 8053 853 9153
CMD ["node", "packages/dns/dist/bin.js"]

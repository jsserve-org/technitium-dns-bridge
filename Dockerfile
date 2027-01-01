ARG BUN_IMAGE=oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709
# The only runtime dependency is pure JavaScript, so both targets can share the install.
FROM --platform=$BUILDPLATFORM ${BUN_IMAGE} AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

FROM ${BUN_IMAGE}
LABEL org.opencontainers.image.source="https://github.com/jsserve-org/technitium-dns-bridge"
WORKDIR /app
COPY --from=dependencies /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
ENV HOST=0.0.0.0
EXPOSE 8081
USER bun
CMD ["bun", "src/index.ts"]

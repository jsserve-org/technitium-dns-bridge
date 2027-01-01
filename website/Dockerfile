FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS build
WORKDIR /site
ENV ASTRO_TELEMETRY_DISABLED=1
RUN corepack enable && corepack install --global pnpm@10.28.2
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile
COPY . .
ARG SITE_URL=https://powerapi-bridge.agents.ai.yhw.tw
RUN pnpm build

FROM nginx:alpine@sha256:25a0ee122bb000ec1286aa01f6dd34c8e01fb1a2c730e723398c513093cdc2c8
COPY nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /site/dist/ /site/
EXPOSE 80

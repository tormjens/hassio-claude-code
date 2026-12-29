# syntax=docker/dockerfile:1
#
# Claude Browser add-on image: compile the TypeScript server on the build host's
# own platform, then add it to the Home Assistant base image with Chromium.

ARG BUILD_FROM=ghcr.io/home-assistant/base:3.24

FROM --platform=$BUILDPLATFORM node:22-alpine AS build
WORKDIR /build
COPY server/package.json server/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY server/ ./
# The runtime dependencies are plain JavaScript, so they suit any target arch.
RUN npm run build && npm prune --omit=dev

FROM ${BUILD_FROM}

# Noto covers most scripts; the emoji font is for names and Markdown cards.
RUN apk add --no-cache \
        nodejs \
        chromium \
        font-noto \
        font-noto-emoji \
    && adduser -D -h /home/browser browser

ENV NODE_ENV=production \
    CLAUDE_BROWSER_CHROMIUM=/usr/bin/chromium

WORKDIR /opt/claude-ha-browser
COPY --from=build /build/package.json ./
COPY --from=build /build/node_modules ./node_modules
COPY --from=build /build/dist ./dist
COPY rootfs /

# Home Assistant add-on labels. io.hass.version/arch are set by the builder.
ARG BUILD_ARCH
ARG BUILD_VERSION
LABEL \
    io.hass.name="Claude Browser" \
    io.hass.description="Lets Claude for Home Assistant see your dashboards and check its own changes" \
    io.hass.type="app" \
    io.hass.version="${BUILD_VERSION}" \
    io.hass.arch="${BUILD_ARCH}" \
    org.opencontainers.image.title="Claude Browser" \
    org.opencontainers.image.source="https://github.com/tormjens/hassio-claude-code" \
    org.opencontainers.image.licenses="MIT"

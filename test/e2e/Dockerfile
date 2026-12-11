# The machine the end-to-end tests run Obsidian on: Linux, a virtual X display and a window
# manager, the libraries Electron needs, Node to run WebdriverIO, and Bun to install the packages
# bun.lock pins. Obsidian itself is not in the image: wdio-obsidian-service downloads the versions
# a run asks for into the cache volume scripts/e2e.ts mounts at /cache. socat gives Neon the
# address it was told it is served at, on the container's loopback, as on the machine it runs on.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8

RUN apt-get update \
  && apt-get install --yes --no-install-recommends \
    ca-certificates \
    socat \
    xvfb \
    xauth \
    herbstluftwm \
    x11-xserver-utils \
    dbus \
    dbus-x11 \
    libgtk-3-0 \
    libnss3 \
    libasound2 \
    libgbm1 \
    libxss1 \
    libxshmfence1 \
    libxkbcommon0 \
    libdrm2 \
    libatk-bridge2.0-0 \
    libcups2 \
    libsecret-1-0 \
    libnotify4 \
    fonts-dejavu-core \
    fonts-liberation \
  && rm -rf /var/lib/apt/lists/*

RUN npm install --global bun@1.4.4 && bun --version

WORKDIR /work

#!/bin/sh
# Inside the end-to-end tests' container: installs the packages for Linux, builds the plugin,
# starts a virtual display with a window manager, and runs WebdriverIO, which downloads the
# Obsidian versions it is asked for and drives them.
set -eu

bun install --frozen-lockfile
# The bundle alone: make check type-checks.
node esbuild.config.mjs production
# The plugins specs turn on: one keeps a note's editor empty as Obsidian starts, another stamps
# a note's front matter as Obsidian writes it.
for plugin in slow-open stamp; do
  node node_modules/esbuild/bin/esbuild "test/e2e/plugins/$plugin/main.ts" --bundle \
    --format=cjs --target=es2022 --external:obsidian --log-level=warning \
    --outfile="test/e2e/plugins/$plugin/main.js"
done

# Neon's own address, NEON_E2E_ORIGIN, which its OAuth metadata names, answers here as on the
# machine it runs on.
socat "TCP-LISTEN:${NEON_E2E_PORT},bind=127.0.0.1,fork,reuseaddr" TCP:web:80 &

export DISPLAY=:99
Xvfb "$DISPLAY" -screen 0 1600x1000x24 -nolisten tcp -noreset >/tmp/xvfb.log 2>&1 &
tries=0
until xset q >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -gt 100 ]; then
    cat /tmp/xvfb.log >&2
    echo "The virtual display did not start." >&2
    exit 1
  fi
  sleep 0.1
done
# Some of Obsidian's windows and focus need a window manager. Its windows float, each the size
# it asks for, rather than sharing the screen as tiles when several Obsidians run at once.
herbstluftwm >/tmp/wm.log 2>&1 &
tries=0
until herbstclient version >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -gt 100 ]; then
    cat /tmp/wm.log >&2
    echo "The window manager did not start." >&2
    exit 1
  fi
  sleep 0.1
done
herbstclient floating on
DBUS_SESSION_BUS_ADDRESS=$(dbus-daemon --session --fork --print-address)
export DBUS_SESSION_BUS_ADDRESS

exec node node_modules/@wdio/cli/bin/wdio.js run test/e2e/wdio.conf.mts

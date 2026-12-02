# Hermes Agent for Northflank
#
# A thin layer over the official image, which provides Hermes itself, its
# native web dashboard, and HERMES_HOME=/opt/data for all mutable state (mount
# the Northflank volume there).
#
# This layer adds a small Node wrapper (src/) as the container's main process,
# like the OpenClaw template:
#   - starts and supervises `hermes dashboard` (127.0.0.1:9119) and
#     `hermes gateway run`, restarting either if it exits
#   - SETUP_PASSWORD login on $PORT, the only public surface
#   - /setup first-run wizard (provider, key, model, chat channels)
#   - /healthz for Northflank's probes
#   - reverse proxy (HTTP + WebSocket) to the dashboard
#
# Why the wrapper supervises instead of upstream's s6-overlay: on Northflank,
# PID 1 is the platform's env-injector, and s6's /init refuses to run unless it
# is PID 1. The image detects this and skips s6 (still running its root
# bootstrap: volume ownership, config seeding), so nothing else would keep the
# dashboard and gateway alive.
#
# To upgrade Hermes, bump HERMES_VERSION (tags: https://hub.docker.com/r/nousresearch/hermes-agent/tags).
# Read the release notes first: an older image refuses a newer config schema.
ARG HERMES_VERSION=v0.23.6
FROM nousresearch/hermes-agent:${HERMES_VERSION}

# HERMES_DASHBOARD stays unset on purpose. When s6 does run (e.g. local
# `docker run`, where the entrypoint is PID 1), it would otherwise start a
# second dashboard on the port the wrapper's dashboard uses.
ENV HERMES_DASHBOARD_PORT=9119 \
    PORT=8080

# No RUN steps on purpose: a RUN makes BuildKit unpack the multi-GB base image
# into a snapshot, which exhausts build ephemeral storage. COPY-only layers are
# stacked on the base without unpacking it. Files keep git's modes (0644,
# root-owned), readable by the hermes user the wrapper runs as.
COPY src/ /opt/northflank/src/

# 8080: wrapper (public).
# 8642: gateway's OpenAI-compatible API server (bearer-key protected; private
#       unless you make the port public in Northflank).
EXPOSE 8080 8642

# Upstream's ENTRYPOINT runs the root bootstrap, then executes this command as
# the unprivileged `hermes` user (UID 10000).
CMD ["node", "/opt/northflank/src/server.js"]

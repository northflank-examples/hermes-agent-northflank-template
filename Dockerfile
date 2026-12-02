# Hermes Agent for Northflank
#
# A thin layer over the official image, which already provides:
#   - s6-overlay as PID 1, supervising the gateway and dashboard (restart on crash)
#   - the native web dashboard (Chat, Models, Keys, Channels, Pairing, Logs, ...)
#   - HERMES_HOME=/opt/data for all mutable state (mount the Northflank volume here)
#
# This layer adds a small Node wrapper (src/) that, like the OpenClaw template,
# is the only public surface on $PORT:
#   - SETUP_PASSWORD login for everything
#   - /setup first-run wizard (provider, key, model, chat channels)
#   - /healthz for Northflank's probes
#   - reverse proxy (HTTP + WebSocket) to the dashboard on 127.0.0.1:9119
#
# To upgrade Hermes, bump HERMES_VERSION (tags: https://hub.docker.com/r/nousresearch/hermes-agent/tags).
# Read the release notes first: an older image refuses a newer config schema.
ARG HERMES_VERSION=v0.23.6
FROM nousresearch/hermes-agent:${HERMES_VERSION}

# Run the upstream dashboard as a supervised s6 service, bound to loopback
# only. On loopback Hermes needs no auth provider of its own; the wrapper is the
# auth boundary. Do NOT set HERMES_DASHBOARD_PUBLIC_URL: it turns Hermes's own
# auth gate back on, and without an auth provider the dashboard refuses to start.
ENV HERMES_DASHBOARD=1 \
    HERMES_DASHBOARD_HOST=127.0.0.1 \
    HERMES_DASHBOARD_PORT=9119 \
    PORT=8080

# No RUN steps on purpose: a RUN makes BuildKit unpack the multi-GB base image
# into a snapshot, which exhausts build ephemeral storage. COPY-only layers are
# stacked on the base without unpacking it. COPY keeps git's file modes
# (files 0644, dirs 0755, `run` 0755), all root-owned and readable by hermes.

# Wrapper code (Node built-ins only; uses the Node runtime shipped in the image).
COPY src/ /opt/northflank/src/

# Register the wrapper as an s6 longrun next to upstream's dashboard service.
# This merges into the existing tree: it adds the northflank-wrapper service
# dir and the empty user/contents.d/northflank-wrapper file, which puts the
# service in the "user" bundle so s6 starts it at boot.
COPY docker/s6-rc.d/ /etc/s6-overlay/s6-rc.d/

# 8080: wrapper (public).
# 8642: gateway's OpenAI-compatible API server (bearer-key protected; private
#       unless you make the port public in Northflank).
EXPOSE 8080 8642

# Keep upstream's ENTRYPOINT (the s6 dispatcher). `gateway run` hands the
# gateway to s6 supervision and keeps the container alive while it restarts.
CMD ["gateway", "run"]

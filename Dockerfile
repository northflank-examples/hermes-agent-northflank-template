# Hermes Agent for Northflank: the official image plus a Node wrapper (src/)
# that supervises the Hermes dashboard and gateway and serves /setup on $PORT.
#
# HERMES_VERSION is bumped by .github/workflows/bump-hermes-version.yml, which
# opens a PR with a smoke test of the new image.
ARG HERMES_VERSION=v0.23.6
FROM nousresearch/hermes-agent:${HERMES_VERSION}

# HERMES_DASHBOARD stays unset: where s6 does run (local `docker run`), it would
# start a second dashboard on the wrapper's dashboard port.
ENV HERMES_DASHBOARD_PORT=9119 \
    PORT=8080

# COPY only, no RUN: a RUN makes BuildKit unpack the multi-GB base image and
# exhausts build ephemeral storage.
COPY src/ /opt/northflank/src/

# 8080: wrapper (public). 8642: gateway's OpenAI-compatible API (bearer-key protected).
EXPOSE 8080 8642

# Upstream's entrypoint runs its root bootstrap, then this as the `hermes` user.
CMD ["node", "/opt/northflank/src/server.js"]

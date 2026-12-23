FROM node:24-trixie-slim

# Tools the agents and the Cloud panel use. socat is explained at CMD.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl fd-find git openssh-client ripgrep socat \
  && rm -rf /var/lib/apt/lists/*

# gh comes from GitHub's own repository: Debian's is too old for Copilot tasks.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update \
  && apt-get install -y --no-install-recommends gh \
  && rm -rf /var/lib/apt/lists/*

RUN npm install -g @earendil-works/pi-coding-agent@1.11.0

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY . .
# Copied files keep your machine's permissions, which may hide them from the node user.
RUN chmod -R a+rX /app
RUN mkdir -p /data /workspace && chown node:node /data /workspace

# Keep everything worth saving under /data, and start agents in /workspace.
ENV PORT=4173 \
    STUDIO_IN_DOCKER=1 \
    PI_CODING_AGENT_DIR=/data/pi-agent \
    PI_ROSTER_FILE=/data/agents.json \
    PI_SESSIONS_ROOT=/data/sessions \
    PI_SETTINGS_FILE=/data/settings.local.json \
    PI_DEFAULT_CWD=/workspace \
    GH_CONFIG_DIR=/data/gh

USER node
EXPOSE 8080

# Studio only answers requests from its own machine, and Docker's published ports
# arrive from outside the container. socat passes them on from inside it.
# Only publish port 8080 to 127.0.0.1: anyone who can reach it can run commands.
CMD ["sh", "-c", "socat TCP-LISTEN:8080,fork,reuseaddr TCP:127.0.0.1:$PORT & exec node server.mjs"]

FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    HOME=/data/home \
    ORCA_USER_DATA_PATH=/data/orca \
    PATH="/opt/orca-server/bin:/data/home/.local/bin:/usr/local/bin:/usr/bin:/bin"

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    jq \
    openssh-client \
    openssl \
    python3 \
    ripgrep \
    tar \
    && rm -rf /var/lib/apt/lists/*

# Install Node.js 22 LTS for global Agent CLIs (Claude Code, Codex, Gemini CLI, OpenCode, etc.)
RUN curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g @anthropic-ai/claude-code @openai/codex @google/gemini-cli \
    && npm cache clean --force \
    && rm -rf /var/lib/apt/lists/*

# Install Orca Desk-Tunnel Linux headless server from this repo's prebuilt GitHub Release
ARG ORCA_RELEASE_REPO=Dgkncn/orca-desk-tunnel
ARG ORCA_VERSION=desk-tunnel-latest
RUN arch="$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')" \
    && mkdir -p /opt/orca-server \
    && if [ "$ORCA_VERSION" = "latest" ]; then \
         url="https://github.com/${ORCA_RELEASE_REPO}/releases/latest/download/orca-server-linux-${arch}.tar.gz"; \
       else \
         url="https://github.com/${ORCA_RELEASE_REPO}/releases/download/${ORCA_VERSION}/orca-server-linux-${arch}.tar.gz"; \
       fi \
    && curl -fsSL "$url" | tar -xz -C /opt/orca-server --strip-components=1

COPY entrypoint.sh /usr/local/bin/orca-cloud-entrypoint.sh
RUN sed -i 's/\r$//' /usr/local/bin/orca-cloud-entrypoint.sh && chmod +x /usr/local/bin/orca-cloud-entrypoint.sh

VOLUME ["/data"]
EXPOSE 6768

ENTRYPOINT ["/usr/local/bin/orca-cloud-entrypoint.sh"]

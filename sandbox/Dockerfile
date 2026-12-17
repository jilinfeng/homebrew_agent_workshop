FROM node:22.22.0-bookworm-slim
ARG BUBBLEWRAP_VERSION=0.8.0-2+deb12u1
RUN apt-get update \
    && apt-get install -y --no-install-recommends "bubblewrap=${BUBBLEWRAP_VERSION}" \
        bash python3 git jq ripgrep file tree sqlite3 zip unzip xz-utils tar \
    && rm -rf /var/lib/apt/lists/*
COPY text-summary.mjs publish-artifact.mjs verify.mjs chat.mjs /opt/workbench/
USER 1000:1000

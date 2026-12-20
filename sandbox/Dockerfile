FROM node:22.22.0-bookworm-slim AS policy
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY inner-seccomp.c /tmp/
RUN gcc -Wall -Wextra -Werror /tmp/inner-seccomp.c -lseccomp -o /tmp/compile-policy \
    && /tmp/compile-policy > /inner-seccomp.bpf && test -s /inner-seccomp.bpf

FROM policy AS policy-test
COPY test-seccomp.c verify.mjs /tmp/
RUN gcc -Wall -Wextra -Werror /tmp/test-seccomp.c -o /tmp/test-filter
USER 1000:1000
CMD ["/bin/sh", "-c", "exec /tmp/test-filter node /tmp/verify.mjs policy </inner-seccomp.bpf"]

FROM node:22.22.0-bookworm-slim
ARG BUBBLEWRAP_VERSION=0.8.0-2+deb12u1
RUN apt-get update \
    && apt-get install -y --no-install-recommends "bubblewrap=${BUBBLEWRAP_VERSION}" \
        bash python3 git jq ripgrep file tree sqlite3 zip unzip xz-utils tar \
    && rm -rf /var/lib/apt/lists/*
COPY text-summary.mjs publish-artifact.mjs verify.mjs chat.mjs /opt/workbench/
COPY --from=policy /inner-seccomp.bpf /opt/
COPY launch.sh /opt/
USER 1000:1000

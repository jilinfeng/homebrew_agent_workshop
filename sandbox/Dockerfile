FROM node:22.22.0-bookworm-slim AS policy
RUN apt-get update && apt-get install -y --no-install-recommends gcc libc6-dev libseccomp-dev
COPY inner-seccomp.c /tmp/
RUN gcc -Wall -Wextra -Werror /tmp/inner-seccomp.c -lseccomp -o /tmp/compile-policy \
    && /tmp/compile-policy > /inner-seccomp.bpf && test -s /inner-seccomp.bpf

COPY launch.c /tmp/
RUN mkdir -p /opt/workbench && mv /inner-seccomp.bpf /opt/workbench/ \
    && gcc -Wall -Wextra -Werror /tmp/launch.c -o /opt/workbench/launch

FROM policy AS policy-test
COPY test-seccomp.c verify.mjs /tmp/
RUN gcc -Wall -Wextra -Werror /tmp/test-seccomp.c -o /tmp/test-filter
USER 1000:1000
CMD ["/opt/workbench/launch", "/tmp/test-filter", "/usr/local/bin/node", "/tmp/verify.mjs", "policy"]

FROM python:3.12-slim AS excel
RUN pip install --no-cache-dir --no-compile --target /excel openpyxl==3.1.5 et-xmlfile==2.0.0 defusedxml==0.7.1

FROM node:22.22.0-bookworm-slim
ARG BUBBLEWRAP_VERSION=0.8.0-2+deb12u1
RUN apt-get update \
    && apt-get install -y --no-install-recommends "bubblewrap=${BUBBLEWRAP_VERSION}" \
        bash python3 git jq ripgrep file tree sqlite3 zip unzip xz-utils tar \
    && rm -rf /var/lib/apt/lists/*
COPY --from=excel /excel/ /usr/lib/python3/dist-packages/
COPY check-xlsx.py text-summary.mjs publish-artifact.mjs verify.mjs chat.mjs delivery-check.mjs /opt/workbench/
COPY --from=policy /opt/workbench/ /opt/workbench/
USER 1000:1000

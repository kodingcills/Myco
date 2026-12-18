# The Linux R1 runner (#1187): the pinned public-R1 runner path in one image, so arm (c)'s
# self-check sandbox (src/gate-hooks/osworld/myco_done_gate.py, SANDBOX_COMMAND) can be built.
# The sandbox is Linux-only (util-linux and unprivileged user namespaces); the trial host's
# macOS runner reported `isolation-unavailable` for every probe.
#
# What it holds:
#  - Ubuntu 24.04 with its distribution Python 3.12 (it seeds from getrandom(), which the
#    sandbox needs: it has no /dev) and util-linux (unshare, mount, pivot_root, umount, setpriv);
#  - OSWorld at the pin with both documented patches applied (the runner and gate-hook patch,
#    the provider-registry patch), at /opt/osworld, the runner's working directory;
#  - the runner's Python imports, hash-pinned (requirements-runner.txt), in /opt/r1-venv;
#  - this Myco commit at /opt/myco with its locked Node dependencies (scripts/r1-launch.ts, the
#    gate hook, the route modules, the gate MCP server for arm (b));
#  - Node 24 and the Docker CLI (checksum-pinned), and Claude Code at a pinned version for the
#    $0 model route.
#
# What it never holds: a key, a token or a Claude login. The route's login lives in a config
# directory the operator mounts at run time (CLAUDE_CONFIG_DIR, docs/benchmark/upstream/
# host-requirements.md), read by `claude` at the point of use; nothing is in argv or ENV.
#
# Build (from a clean tree of one Myco commit, so the image is exactly that commit):
#   git archive HEAD | docker build -f src/benchmark/upstream/runner/Dockerfile \
#     -t myco-r1-runner:<sha8> -
# The image is pinned by the digest docker reports for it (name@sha256:...), as the fleet image is.

FROM ubuntu:24.04
ARG OSWORLD_COMMIT=0ad41bee56565efe7bb3c3a5ebc67590a1b8276f
ARG NODE_VERSION=24.4.1
ARG NODE_SHA256=555659c36fc72d0617e278b5d26ffcaebc3760a3de354926b1e5f1b0bfd66083
ARG DOCKER_VERSION=27.5.1
ARG DOCKER_SHA256=e6b53725a73763ab3f988c73f8772eaed429754c1a579db5ff11f21990fd1817
ARG PNPM_VERSION=10.34.9
ARG CLAUDE_CODE_VERSION=2.1.323
ENV DEBIAN_FRONTEND=noninteractive LANG=C.UTF-8 LC_ALL=C.UTF-8

# python3-venv: the runner venv. util-linux and bash are in the base image; listed so a slimmer
# base cannot drop them silently. xz-utils: the Node tarball. git: the OSWorld clone.
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3 python3-venv util-linux bash ca-certificates curl git xz-utils \
      libgl1 libglib2.0-0 libsndfile1 \
  && apt-get clean && rm -rf /var/lib/apt/lists/*

# Node (checksum-pinned) and the Docker CLI only (checksum-pinned static build; the daemon is the
# VM's, reached through the mounted socket).
RUN arch="$(dpkg --print-architecture)" && test "$arch" = arm64 \
  && curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-arm64.tar.xz" \
  && echo "${NODE_SHA256}  /tmp/node.tar.xz" | sha256sum -c - \
  && tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 \
     --exclude='*/CHANGELOG.md' --exclude='*/README.md' --exclude='*/LICENSE' \
  && rm /tmp/node.tar.xz \
  && curl -fsSL -o /tmp/docker.tgz "https://download.docker.com/linux/static/stable/aarch64/docker-${DOCKER_VERSION}.tgz" \
  && echo "${DOCKER_SHA256}  /tmp/docker.tgz" | sha256sum -c - \
  && tar -xzf /tmp/docker.tgz -C /tmp docker/docker \
  && install -m 0755 /tmp/docker/docker /usr/local/bin/docker \
  && rm -rf /tmp/docker /tmp/docker.tgz \
  && npm install -g --no-fund --no-audit "pnpm@${PNPM_VERSION}" "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
  && npm cache clean --force

# The runner's Python imports, every byte pinned.
# Wheels first; then the two source-only imports (requirements-runner-sdist.in), built with the
# venv's own pinned setuptools and no compiler in the image.
COPY src/benchmark/upstream/runner/requirements-runner.txt src/benchmark/upstream/runner/requirements-runner-sdist.txt /tmp/
RUN python3 -m venv /opt/r1-venv \
  && /opt/r1-venv/bin/pip install --no-cache-dir --require-hashes --only-binary :all: --no-deps \
     -r /tmp/requirements-runner.txt \
  && /opt/r1-venv/bin/pip install --no-cache-dir --require-hashes --no-binary :all: --no-deps \
     --no-build-isolation -r /tmp/requirements-runner-sdist.txt \
  && rm /tmp/requirements-runner*.txt

# OSWorld at the pin, with both documented patches (the launcher refuses any other commit and the
# grader any other patched digest).
COPY src/gate-hooks/osworld/run_multienv_claude.gate.patch src/benchmark/upstream/fleet/desktop_env_providers.patch /tmp/
RUN git init -q /opt/osworld \
  && git -C /opt/osworld fetch -q --depth 1 https://github.com/xlang-ai/OSWorld "$OSWORLD_COMMIT" \
  && git -C /opt/osworld checkout -q FETCH_HEAD \
  && test "$(git -C /opt/osworld rev-parse HEAD)" = "$OSWORLD_COMMIT" \
  && git -C /opt/osworld apply /tmp/run_multienv_claude.gate.patch /tmp/desktop_env_providers.patch \
  && rm /tmp/*.patch

# R2's checkout (#1308 item 7): a copy of R1's patched checkout with the R2-only keeper patch on
# top (the runner calls src/benchmark/upstream/myco_r2_scored.py). Only `launch --r2` uses it;
# /opt/osworld, R1's, is unchanged.
COPY src/benchmark/upstream/runner/run_multienv_claude.r2-keeper.patch /tmp/r2/
RUN cp -a /opt/osworld /opt/osworld-r2 \
  && git -C /opt/osworld-r2 apply /tmp/r2/run_multienv_claude.r2-keeper.patch \
  && rm -r /tmp/r2

# This Myco commit and its locked dependencies.
COPY . /opt/myco
RUN cd /opt/myco && pnpm install --frozen-lockfile --ignore-scripts && pnpm store prune \
  && install -m 0755 src/benchmark/upstream/runner/entrypoint.sh /usr/local/bin/myco-r1-runner

# The build fails unless the pinned runner path imports: DesktopEnv (its evaluators load every
# metric and getter module), the task loop, and the Myco provider, asset pin, hook and route
# modules, from the paths the launcher stages them from. (Not the AWS manager: it refuses to load
# without AWS_REGION, and the patched runner imports it only for --provider_name aws.)
RUN cd /opt/osworld && PYTHONPATH=/opt/myco/src/benchmark/upstream/fleet:/opt/myco/src/benchmark/upstream:/opt/myco/src/gate-hooks/osworld:/opt/myco/src/osworld-route:/opt/osworld \
    /opt/r1-venv/bin/python -c "import desktop_env.desktop_env, lib_run_single, myco_fleet_provider, hf_asset_pin, myco_done_gate, myco_claude_code_agent, myco_profile_capture, myco_impress_setup" \
  && find /opt/osworld -name __pycache__ -prune -exec rm -rf {} +
RUN cd /opt/osworld-r2 && PYTHONPATH=/opt/myco/src/benchmark/upstream/fleet:/opt/myco/src/benchmark/upstream:/opt/myco/src/gate-hooks/osworld:/opt/myco/src/osworld-route:/opt/osworld-r2 \
    /opt/r1-venv/bin/python -c "import desktop_env.desktop_env, lib_run_single, myco_fleet_provider, hf_asset_pin, myco_r2_scored" \
  && find /opt/osworld-r2 -name __pycache__ -prune -exec rm -rf {} +

# The runner user (not root: Claude Code refuses some modes as root). The operator adds the
# docker socket's group at run time (--group-add). OSWorld writes cache/ and logs/ under its
# checkout, so the runner owns it.
RUN useradd -m -u 1001 -s /bin/bash runner && chown -R runner:runner /opt/osworld /opt/osworld-r2
USER runner
WORKDIR /opt/osworld
ENTRYPOINT ["/usr/local/bin/myco-r1-runner"]
CMD ["help"]

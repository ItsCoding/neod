# Release builder. Builds the neo tree inside debian:trixie so the native modules
# (better-sqlite3, @node-rs/argon2) match the target OS and architecture.
# Driven by install/release/build.sh: `docker buildx build --platform linux/<arch>`
# with the `export` stage written to a directory (its neo/ tree is then packed into the tarball).

ARG DEBIAN_IMAGE=debian:trixie@sha256:4c25275446ca371766b8b093c696782eabce06263fccacb8d5d813b3dc44b308
ARG NODE_VERSION=26.15.0
ARG PNPM_VERSION=11.11.0
ARG PNPM_SHA256=85ef2eff216a1ae90804c00c8dfbfa6685353644650d10906a893c05aedcd884
# Go is only in this container, never on the target. Tarball SHA-256s: install/release/go-checksums.txt.
ARG GO_VERSION=1.27.3

# Caddy with the Cloudflare DNS module (1b.2a). Runs natively on the builder's architecture and cross-compiles (pure Go,
# no cgo), so a build for the other architecture does not run under emulation. The module versions and their hashes are
# pinned by install/release/caddy/go.mod and go.sum; -mod=readonly makes the build fail when either is out of date.
FROM --platform=$BUILDPLATFORM ${DEBIAN_IMAGE} AS caddy
ARG BUILDARCH
ARG TARGETARCH
ARG GO_VERSION
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl \
 && rm -rf /var/lib/apt/lists/*
COPY install/release/go-checksums.txt /tmp/go-checksums.txt
RUN set -eux; \
    case "$BUILDARCH" in amd64|arm64) ;; *) echo "unsupported builder arch: $BUILDARCH" >&2; exit 1 ;; esac; \
    name="go${GO_VERSION}.linux-${BUILDARCH}.tar.gz"; \
    cd /tmp; \
    curl -fsSLo "$name" "https://go.dev/dl/${name}"; \
    grep " ${name}\$" go-checksums.txt | sha256sum -c -; \
    tar -xzf "$name" -C /usr/local; \
    rm -f "$name" go-checksums.txt; \
    /usr/local/go/bin/go version
WORKDIR /caddy
COPY install/release/caddy/main.go install/release/caddy/go.mod install/release/caddy/go.sum ./
RUN --mount=type=cache,target=/root/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eux; \
    case "$TARGETARCH" in amd64|arm64) ;; *) echo "unsupported arch: $TARGETARCH" >&2; exit 1 ;; esac; \
    export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local GOFLAGS=-mod=readonly CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH"; \
    mkdir -p /out; \
    go build -trimpath -buildvcs=false -ldflags '-s -w' -o /out/caddy .; \
    test -s /out/caddy

# The `neod` command that neod hands to the owner's computers (Linux and macOS, amd64 and arm64): pure Go, standard library
# only, so nothing is downloaded and every file is cross-compiled here.
FROM caddy AS cli
ARG NEO_VERSION
WORKDIR /cli
COPY apps/cli/ ./
RUN set -eux; export PATH=/usr/local/go/bin:$PATH GOTOOLCHAIN=local CGO_ENABLED=0; \
    for os in linux darwin; do for arch in amd64 arm64; do \
      GOOS=$os GOARCH=$arch go build -trimpath -buildvcs=false -ldflags "-s -w -X main.version=${NEO_VERSION}" -o /out/cli/neod-$os-$arch .; \
      test -s /out/cli/neod-$os-$arch; \
    done; done

FROM ${DEBIAN_IMAGE} AS build
ARG TARGETARCH
ARG NODE_VERSION
ARG PNPM_VERSION
ARG PNPM_SHA256
ARG NEO_VERSION

# Compilers for node-gyp, in case a native module has no prebuilt binary for this target; unzip for build-vec1.sh.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl xz-utils unzip python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

# Node from the official tarball, SHA-256 checked against the pinned list in the repo.
COPY install/release/node-checksums.txt /tmp/node-checksums.txt
RUN set -eux; \
    case "$TARGETARCH" in amd64) node_arch=x64 ;; arm64) node_arch=arm64 ;; *) echo "unsupported arch: $TARGETARCH" >&2; exit 1 ;; esac; \
    name="node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    cd /tmp; \
    curl -fsSLo "$name" "https://nodejs.org/dist/v${NODE_VERSION}/${name}"; \
    grep " ${name}\$" node-checksums.txt | sha256sum -c -; \
    tar -xJf "$name" -C /usr/local --strip-components=1; \
    rm -f "$name" node-checksums.txt; \
    node --version

# pnpm from the npm registry tarball, SHA-256 checked before install.
RUN set -eux; \
    curl -fsSLo /tmp/pnpm.tgz "https://registry.npmjs.org/pnpm/-/pnpm-${PNPM_VERSION}.tgz"; \
    echo "${PNPM_SHA256}  /tmp/pnpm.tgz" | sha256sum -c -; \
    npm install -g /tmp/pnpm.tgz; \
    rm -f /tmp/pnpm.tgz; \
    pnpm --version

WORKDIR /src
COPY . .
RUN pnpm install --frozen-lockfile
# The vector extension of Memory's search index, from the pinned SQLite source release (its SHA-256 is in the script).
RUN sh install/release/build-vec1.sh /out-vec1
# The server's types take more than the default heap limit of node (about 2 GB).
RUN NODE_OPTIONS=--max-old-space-size=4096 pnpm exec tsc -b apps/server
RUN pnpm --filter @neo/web build

# pnpm 10+ refuses to deploy workspace packages unless they are injected. The setting is passed
# on the command line so the repo's pnpm-workspace.yaml (and the dev install) stay unchanged.
# The deployed app/ holds dist/, drizzle/ and a production node_modules; @neo/shared and
# @neo/host land as injected copies with compiled dist/.
RUN set -eux; \
    mkdir -p /out/neo; \
    pnpm --filter @neo/server deploy --prod --config.inject-workspace-packages=true /out/neo/app; \
    cp -R apps/web/dist /out/neo/web; \
    mkdir -p /out/neo/app/native; \
    cp /out-vec1/vec1.so /out/neo/app/native/vec1.so; \
    (cd /out/neo/app && node -e 'const D = require("better-sqlite3"); new D(":memory:").loadExtension("./native/vec1.so")'); \
    printf '%s\n' "$NEO_VERSION" > /out/neo/VERSION; \
    (cd /out/neo/app && npm pkg set version="$NEO_VERSION"); \
    test -f /out/neo/app/dist/main.js; \
    test -f /out/neo/app/dist/helper/main.js; \
    test -f /out/neo/app/dist/power/main.js; \
    test -f /out/neo/app/dist/agent/main.js; \
    test -f /out/neo/app/dist/memory/index/main.js; \
    test -d /out/neo/app/drizzle; \
    test -f /out/neo/web/index.html

# Prune what the server does not load: sources, tests, TypeScript build caches, and better-sqlite3
# prebuilds for other platforms (only linux-<this arch> is loaded) and the binaries of other systems and processors that the
# onnxruntime-node package carries (Memory's search model). @lydell/node-pty needs no pruning: pnpm installs
# only the optional platform package of this build, and the test below insists on it. pnpm's install state files are dropped too:
# they hold build-time timestamps, which would make the release non-reproducible. app/dist/ and app/drizzle/ stay.
RUN set -eux; \
    case "$TARGETARCH" in amd64) node_arch=x64 ;; arm64) node_arch=arm64 ;; *) echo "unsupported arch: $TARGETARCH" >&2; exit 1 ;; esac; \
    rm -rf /out/neo/app/src; \
    find /out/neo/app -type f \( -name '*.test.*' -o -name '*.tsbuildinfo' \) -delete; \
    rm -f /out/neo/app/node_modules/.modules.yaml /out/neo/app/node_modules/.pnpm-workspace-state-v1.json; \
    find /out/neo/app -path '*/better-sqlite3/prebuilds/*.node' ! -name "linux-${node_arch}.node" -delete; \
    test -f "/out/neo/app/node_modules/better-sqlite3/prebuilds/linux-${node_arch}.node"; \
    test -n "$(find /out/neo/app/node_modules/.pnpm -path "*/@lydell/node-pty-linux-${node_arch}/pty.node" -type f)"; \
    find /out/neo/app/node_modules/.pnpm -path '*/onnxruntime-node/bin/napi-v6/*/*' -prune -type d ! -path "*/linux/${node_arch}" -exec rm -rf {} +; \
    test -n "$(find /out/neo/app/node_modules/.pnpm -path "*/onnxruntime-node/bin/napi-v6/linux/${node_arch}/onnxruntime_binding.node" -type f)"; \
    test -n "$(find /out/neo/app/node_modules/.pnpm -path "*/onnxruntime-node/bin/napi-v6/linux/${node_arch}/libonnxruntime.so.1" -type f)"; \
    test -f /out/neo/app/dist/main.js

# The app templates (apps/server/templates) ship next to dist/ and drizzle/. They are copied after the prune above, which
# deletes *.test.* files: the templates' own tests are part of the templates. node_modules and dist never reach the build
# context (.dockerignore), so a template folder a developer has installed locally is copied without them. `pnpm deploy` already
# put a copy of the folder in app/ (the package has no `files` list) and the prune above took its tests out: that copy goes first,
# or `cp -R` would nest the folder in it (found by the first real release build of this branch).
RUN set -eux; \
    rm -rf /out/neo/app/templates; \
    cp -R apps/server/templates /out/neo/app/templates; \
    test -f /out/neo/app/templates/blank/package.json; \
    test -f /out/neo/app/templates/static/package-lock.json; \
    test -f /out/neo/app/templates/fullstack/server/app.test.ts; \
    test -z "$(find /out/neo/app/templates \( -name node_modules -o -name dist \) -print -quit)"

FROM scratch AS export
COPY --from=build /out/ /
COPY --from=caddy /out/caddy /neo/caddy/caddy
# beside app/, where the server looks for them (apps/server/src/memory/cli.ts)
COPY --from=cli /out/cli /neo/cli/dist

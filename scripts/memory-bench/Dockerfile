# One image for every stage. Node 26 on Debian trixie (the full variant brings git, curl and certificates), pinned by digest.
FROM node:26-trixie@sha256:92161bd46fb90ae229ff170d73c37f231bb152f52d2264b72b8ac5d00c760f21

# onnxruntime-node would fetch GPU libraries after its install, unpinned and unused here.
ENV ONNXRUNTIME_NODE_INSTALL=skip

# better-sqlite3 compiles against the headers this image has, so that node-gyp downloads none.
ENV npm_config_nodedir=/usr/local

# The Qdrant server, v1.21.0, checked against the SHA-256 of the release asset. The static musl build: the glibc one needs a
# newer glibc than trixie has.
RUN set -eu; \
	case "$(dpkg --print-architecture)" in \
	amd64) file=qdrant-x86_64-unknown-linux-musl.tar.gz; \
		sum=3d31e85e54cf6e461680dafdbe7d45ac6e16635ba6e7fa721e1b65c707d03e69 ;; \
	arm64) file=qdrant-aarch64-unknown-linux-musl.tar.gz; \
		sum=dbd156b5242d99c132e29bf51d23fa54e2aa6dc6cb8efdb3d203703a201a1556 ;; \
	*) echo "no qdrant for this architecture" >&2; exit 1 ;; \
	esac; \
	curl -fsSL -o /tmp/qdrant.tar.gz "https://github.com/qdrant/qdrant/releases/download/v1.21.0/$file"; \
	echo "$sum  /tmp/qdrant.tar.gz" | sha256sum -c -; \
	tar -xzf /tmp/qdrant.tar.gz -C /usr/local/bin qdrant; \
	rm /tmp/qdrant.tar.gz

WORKDIR /bench
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .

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

# SQLite's own vector extension, vec1 0.8 (public domain), from the source of the SQLite 3.55.0 release. The SHA-256 is of
# the archive whose SHA3-256 is the one sqlite.org/download.html names (1f452f4ec87773effe57e6cb21a437383b90837d4ad68873de3c
# ecca3c193f0f). Compiled against the SQLite headers of better-sqlite3, into which it is loaded. On x86-64 twice, with and
# without AVX2, chosen at run time (the target vec1multi.so of ext/vec1/Makefile); on arm64 NEON needs no switch.
RUN set -eu; \
	curl -fsSL -o /tmp/sqlite-src.zip https://sqlite.org/2026/sqlite-src-3550000.zip; \
	echo "253298b330bb5c78035db3334610b7aad3f03f92f6079a667ab22d58e3c91a8f  /tmp/sqlite-src.zip" | sha256sum -c -; \
	unzip -q -j /tmp/sqlite-src.zip sqlite-src-3550000/ext/vec1/vec1.c -d /tmp/vec1; \
	cd /tmp/vec1; \
	flags="-O3 -DNDEBUG -fPIC -I/bench/node_modules/better-sqlite3/deps/sqlite3"; \
	if [ "$(dpkg --print-architecture)" = amd64 ]; then \
		gcc -DVEC1SIMD=SCALAR $flags -c vec1.c -o scalar.o; \
		gcc -DVEC1SIMD=AVX2 -mavx2 -mfma $flags -c vec1.c -o avx2.o; \
		gcc -shared scalar.o avx2.o -o /usr/local/lib/vec1.so -lm -lpthread; \
	else \
		gcc $flags -shared vec1.c -o /usr/local/lib/vec1.so -lm -lpthread; \
	fi; \
	rm -rf /tmp/vec1 /tmp/sqlite-src.zip
COPY . .

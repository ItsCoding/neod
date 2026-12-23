#!/bin/sh
# Makes ../reference.json again. Needs network and about 8 GB of free space; nothing but a new folder is mounted. The two
# newer models need newer libraries than the three others, so there are two containers.
# Usage: run-reference.sh [work folder]
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
work=${1:-$(mktemp -d)}
mkdir -p "$work/script" "$work/out"
cp "$here/reference.py" "$work/script/reference.py"
image=python:3.12-slim-trixie@sha256:d348349087e79cfc52b4a3eda389c62ff9cee8f71f01cafb9e0f4e3e7eb70c14

# reference <torch> <packages> <models>
reference() {
	docker run --rm --init --user "$(id -u):$(id -g)" -e HOME=/tmp -e HF_HOME=/tmp/hf \
		-v "$work/script:/script:ro" -v "$work/out:/out" "$image" sh -c "
			set -eu
			python -m venv /tmp/venv
			/tmp/venv/bin/pip install --quiet --index-url https://download.pytorch.org/whl/cpu $1
			/tmp/venv/bin/pip install --quiet $2
			cd /tmp && /tmp/venv/bin/python -I /script/reference.py /out/reference.json $3
		"
}
reference "torch==2.5.1" \
	"transformers==4.47.1 sentence-transformers==3.3.1 sentencepiece==0.2.0 einops==0.8.0" \
	"e5-small granite-107m arctic-m-v2"
reference "torch==2.14.0 torchvision==0.29.0" \
	"transformers==5.27.1 sentence-transformers==6.3.0 pillow==12.0.0" \
	"bekko-a25m gemma-2"
cp "$work/out/reference.json" "$here/../reference.json"

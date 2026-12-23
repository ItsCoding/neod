#!/bin/sh
# Makes ../reference.json again. Needs network and about 4 GB of free space; nothing but a new folder is mounted.
# Usage: run-reference.sh [work folder]
set -eu
here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
work=${1:-$(mktemp -d)}
mkdir -p "$work/script" "$work/out"
cp "$here/reference.py" "$work/script/reference.py"
docker run --rm --init --user "$(id -u):$(id -g)" -e HOME=/tmp -e HF_HOME=/tmp/hf \
	-v "$work/script:/script:ro" -v "$work/out:/out" \
	python:3.12-slim-trixie@sha256:d348349087e79cfc52b4a3eda389c62ff9cee8f71f01cafb9e0f4e3e7eb70c14 sh -c '
		set -eu
		python -m venv /tmp/venv
		/tmp/venv/bin/pip install --quiet --index-url https://download.pytorch.org/whl/cpu torch==2.5.1
		/tmp/venv/bin/pip install --quiet transformers==4.47.1 sentence-transformers==3.3.1 sentencepiece==0.2.0 einops==0.8.0
		cd /tmp && /tmp/venv/bin/python -I /script/reference.py /out/reference.json
	'
cp "$work/out/reference.json" "$here/../reference.json"

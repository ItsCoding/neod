#!/bin/sh
# Measures search databases and embedding models, in containers of one image. Usage: run.sh <stage>... | all
# Data goes to $MEMORY_BENCH_DIR (default ~/.cache/neod-memory-bench), never into the repository.
set -eu

# Every stage, in the order `all` runs them. A new one is a name here and a function stage_<name> below.
STAGES="prepare check"

# `prepare` downloads the pinned sources and model files: the only stage with network.
stage_prepare() { fetching node prepare.mjs; }
# Every package and program loads under the limits of a measurement.
stage_check() { measure check node check.mjs; }

LIMITS="--cpus 4 --cpuset-cpus 0-3 --memory 8g --memory-swap 8g --network none"
IMAGE=neod-memory-bench

# A container with network and without limits.
fetching() {
	docker run --rm --init --user "$(id -u):$(id -g)" -e HOME=/tmp -e MEMORY_BENCH_DIR=/data -v "$data:/data" "$IMAGE" "$@"
}

# measure <result> <command>...: a container with the limits and without network. The command stores results/<result>.json
# through runStage. When the kernel killed it for its memory, that is its result: written here, so that no table ever shows a
# gap or the number of an earlier run.
measure() {
	result=$1
	shift
	container=$IMAGE-$result
	docker rm -f "$container" >/dev/null 2>&1 || true
	status=0
	# $LIMITS is a list of words.
	# shellcheck disable=SC2086
	docker run --name "$container" --init $LIMITS --user "$(id -u):$(id -g)" -e HOME=/tmp -e MEMORY_BENCH_DIR=/data \
		-v "$data:/data" "$IMAGE" "$@" || status=$?
	killed=$(docker inspect -f '{{.State.OOMKilled}}' "$container" 2>/dev/null) || killed=false
	docker rm -f "$container" >/dev/null 2>&1 || true
	if [ "$killed" = true ]; then
		mkdir -p "$data/results"
		printf '{"failed":"ran out of memory"}\n' >"$data/results/$result.json.tmp"
		mv "$data/results/$result.json.tmp" "$data/results/$result.json"
		echo "$result: ran out of memory" >&2
		return 0
	fi
	return "$status"
}

usage() {
	echo "usage: run.sh <stage>... | all   (stages: $STAGES)" >&2
	exit 2
}

[ $# -gt 0 ] || usage
if [ "$1" = all ]; then
	# shellcheck disable=SC2086
	set -- $STAGES
fi
for stage in "$@"; do
	case " $STAGES " in
	*" $stage "*) ;;
	*)
		echo "unknown stage: $stage" >&2
		usage
		;;
	esac
done

here=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd -P)
repository=$(CDPATH='' cd -- "$here/../.." && pwd -P)
outside_repository() {
	case $1/ in
	"$repository"/*)
		echo "the data folder must not be inside the repository: $1" >&2
		exit 2
		;;
	esac
}
data=${MEMORY_BENCH_DIR:-$HOME/.cache/neod-memory-bench}
case $data in
/*) ;;
*) data=$PWD/$data ;;
esac
outside_repository "$data"
mkdir -p "$data"
data=$(CDPATH='' cd -- "$data" && pwd -P)
outside_repository "$data"

docker build --tag "$IMAGE" "$here"
for stage in "$@"; do
	echo "== $stage" >&2
	"stage_$stage"
done

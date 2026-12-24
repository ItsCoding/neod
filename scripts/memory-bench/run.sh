#!/bin/sh
# Measures search databases and embedding models, in containers of one image. Usage: run.sh <stage>... | all
# Data goes to $MEMORY_BENCH_DIR (default ~/.cache/neod-memory-bench), never into the repository.
set -eu

# Every stage, in the order `all` runs them (it leaves out zvec-per-project). A new one is a name here and a function stage_<name> below.
STAGES="prepare check models speed vectors"

# `prepare` downloads the pinned sources and model files: the only stage with network.
stage_prepare() { fetching node prepare.mjs; }
# Every package and program loads under the limits of a measurement.
stage_check() { measure check node check.mjs; }
# What the embedding models find: each model in its own container, then the ways of searching on what they stored. These are
# no speed numbers, so other work may run beside it.
stage_models() {
	for model in ${MEMORY_BENCH_MODELS:-$MODELS}; do
		measure "model-$model" node embed-models.mjs "$model"
	done
	measure quality node embed-models.mjs score
}
# How fast and how big they are: only on a quiet machine, all models directly after each other, three rounds. The models of
# MEMORY_BENCH_SPEED_MODELS, when set, and the others are stored as not measured.
stage_speed() {
	quiet
	rm -f "$data"/results/speed*.json
	for turn in 1 2 3; do
		for model in ${MEMORY_BENCH_SPEED_MODELS:-$MODELS}; do
			quiet
			measure "speed-$model-$turn" node speed.mjs "$model" "$turn" "$outside"
		done
	done
	measure speed node speed.mjs summary
}
# One million vectors for the database measurements, of the model in MEMORY_BENCH_VECTOR_MODEL or else the fastest one; as
# many real ones beside the model's pool as MEMORY_BENCH_VECTOR_HOURS (default 5) allow. No measurement: it may run beside other work, and stopped half way, it goes on where it was.
stage_vectors() { measure vectors node vectors.mjs ${MEMORY_BENCH_VECTOR_MODEL:+"$MEMORY_BENCH_VECTOR_MODEL"}; }

MODELS="e5-small granite-107m arctic-m-v2 bekko-a25m gemma-2"

# The processor ticks of the whole machine so far: busy ones, and all.
cpu_ticks() { awk '/^cpu /{busy = $2+$3+$4+$7+$8+$9; print busy, busy+$5+$6}' /proc/stat; }

# Looks from outside the containers whether something else works on this machine, and sets `outside` to what it saw. Busy
# are more than MEMORY_BENCH_MAX_BUSY processors (default 1) over a few seconds, or another container of this tool.
quiet() {
	names=$(docker ps --format '{{.Names}}')
	before=$(cpu_ticks)
	sleep "${MEMORY_BENCH_SAMPLE_SECONDS:-5}"
	busy=$(echo "$before $(cpu_ticks)" | awk -v n="$(nproc)" '{all = $4-$2; printf "%.2f", (all > 0 ? ($3-$1)/all*n : 0)}')
	read -r load1 load5 load15 _ </proc/loadavg
	containers=$(printf '%s\n' "$names" | grep -c . || true)
	outside="{\"loadavg\":[$load1,$load5,$load15],\"busyCpus\":$busy,\"containers\":$containers}"
	ours=$(printf '%s\n' "$names" | grep '^neod-memory-bench' || true)
	if [ -n "$ours" ] || awk -v busy="$busy" -v most="${MEMORY_BENCH_MAX_BUSY:-1}" 'BEGIN { exit !(busy > most) }'; then
		echo "not quiet: $busy processors busy, ${ours:-no} other container of this tool; $outside" >&2
		return 3
	fi
}

# Another image name, other processors and less memory: to run beside a measurement that must not be disturbed.
MEMORY=${MEMORY_BENCH_MEMORY:-8g}
LIMITS="--cpus 4 --cpuset-cpus ${MEMORY_BENCH_CPUSET:-0-3} --memory $MEMORY --memory-swap $MEMORY --network none"
IMAGE=${MEMORY_BENCH_IMAGE:-neod-memory-bench}

# A container with network and without limits.
fetching() {
	docker run --rm --init --user "$(id -u):$(id -g)" -e HOME=/tmp -e MEMORY_BENCH_DIR=/data -v "$data:/data" "$IMAGE" "$@"
}

# measure <result> <command>...: a container with the limits and without network. The command stores results/<result>.json
# through runStage. When the kernel killed it for its memory, that is its result: written here, so that no table ever shows a
# gap or the number of an earlier run.
time_limit=
measure() {
	result=$1
	shift
	container=$IMAGE-$result
	docker rm -f "$container" >/dev/null 2>&1 || true
	status=0
	# $LIMITS is a list of words.
	# shellcheck disable=SC2086
	$time_limit docker run --name "$container" --init $LIMITS --user "$(id -u):$(id -g)" -e HOME=/tmp -e MEMORY_BENCH_DIR=/data \
		-e "MEMORY_BENCH_VECTOR_HOURS=${MEMORY_BENCH_VECTOR_HOURS:-5}" -v "$data:/data" "$IMAGE" "$@" || status=$?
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

# As `measure`, but a container that runs longer than its time is ended, and that is its result: the million is measured at
# night, and one engine must not take it all. The harness limits each of its steps itself (bench-engine.mjs); this is for
# what that cannot end. What was measured until then stays in results/<result>.partial.json.
measure_engine() {
	minutes=${MEMORY_BENCH_ENGINE_MINUTES:-300}
	time_limit="timeout --foreground -k 60 ${minutes}m"
	ended=0
	measure "$@" || ended=$?
	time_limit=
	# 124: the time was up; 137: it had to be killed.
	case $ended in
	124 | 137)
		mkdir -p "$data/results"
		printf '{"failed":"not finished after %s minutes"}\n' "$minutes" >"$data/results/$1.json"
		echo "$1: not finished after $minutes minutes" >&2
		return 0
		;;
	esac
	return "$ended"
}

# The databases, after the stage that makes the vectors. `test-engines` tries each with 500 made-up pieces; each other stage
# measures one, with the million pieces, in its own container: run one at a time, on a machine that does nothing else.
STAGES="$STAGES test-engines lancedb qdrant sqlite-vec sqlite-per-project vec1-per-project zvec-per-project compare-words"
# Under the limits and without network, but it stores nothing: a failing test stops the run.
stage_test_engines() {
	# $LIMITS is a list of words.
	# shellcheck disable=SC2086
	docker run --rm --init $LIMITS --user "$(id -u):$(id -g)" -e HOME=/tmp "$IMAGE" node --test --test-concurrency=1 test/
}
stage_lancedb() { measure_engine engine-lancedb node bench-engine.mjs lancedb; }
stage_qdrant() { measure_engine engine-qdrant node bench-engine.mjs qdrant; }
# Exact search, and the small form: 1 bit, then ranked again.
stage_sqlite_vec() {
	# The second form is measured also when the first fails.
	first=0
	measure_engine engine-sqlite-vec node bench-engine.mjs sqlite-vec || first=$?
	measure_engine engine-sqlite-vec-bit node bench-engine.mjs sqlite-vec-bit
	return "$first"
}
# One database (collection) for each project.
stage_sqlite_per_project() { measure_engine engine-sqlite-per-project node bench-engine.mjs sqlite-per-project; }
stage_vec1_per_project() { measure_engine engine-vec1-per-project node bench-engine.mjs vec1-per-project; }
stage_zvec_per_project() { measure_engine engine-zvec-per-project node bench-engine.mjs zvec-per-project; }
# How much of what one common index finds by words each stored result finds; run after the databases.
stage_compare_words() {
	# $LIMITS is a list of words.
	# shellcheck disable=SC2086
	docker run --rm --init $LIMITS --user "$(id -u):$(id -g)" -e HOME=/tmp -e MEMORY_BENCH_DIR=/data -v "$data:/data" \
		"$IMAGE" node compare-words.mjs
}

usage() {
	echo "usage: run.sh <stage>... | all   (stages: $STAGES)" >&2
	exit 2
}

[ $# -gt 0 ] || usage
# `all` leaves out zvec-per-project: with the million pieces one search over many projects takes minutes. It runs when named.
if [ "$1" = all ]; then
	# The names are words.
	# shellcheck disable=SC2046,SC2086
	set -- $(printf '%s\n' $STAGES | grep -vx zvec-per-project)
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
	# A function name has no "-".
	"stage_$(echo "$stage" | tr - _)"
done

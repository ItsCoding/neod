// The `speed` stage, the only source of speed numbers. run.sh starts it on a quiet machine, three rounds of all models:
// `speed.mjs <model> <round> <load before, as JSON>`, then `speed.mjs summary`. Each model embeds the same 3,000 pieces one
// at a time; also measured: one question, the start of a process to its first answer (with the model file in the page cache
// and not), and the memory. What others used of the processors during a run is stored with it.
// `probe <what> <model>` is what a measurement starts in a process of its own, so that its start and memory are its own.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BATCH, evalSet, modelDir, queries, THREADS } from "./embed-models.mjs";
import { loadEmbedder, MODELS } from "./lib/embed.mjs";
import { cpuTicks, outsideCpus, summarise } from "./lib/speed.mjs";
import { runStage } from "./lib/stage.mjs";

const PIECES = 3000;
/** The texts to embed, written for the probe, so that its memory holds no other pieces. */
const SAMPLE = "/tmp/speed-sample.json";

const round = (x, digits = 1) => Math.round(x * 10 ** digits) / 10 ** digits;
const median = (list) => {
	const sorted = [...list].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
};
const megabytes = (bytes) => Math.round(bytes / 2 ** 20);
const rss = () => megabytes(process.memoryUsage().rss);
const peakRss = () => megabytes(process.resourceUsage().maxRSS * 1024);

/** Every `n`th piece of the eval set, so that all projects are in it, the same ones for every model. */
const sample = (pieces) => {
	const step = Math.max(1, Math.floor(pieces.length / PIECES));
	return pieces
		.filter((_, i) => i % step === 0)
		.slice(0, PIECES)
		.map((piece) => piece.text);
};

/** The processors the threads of this process may run on: one list when the runtime pins none. */
const affinity = () => {
	const lists = readdirSync("/proc/self/task").map(
		(task) =>
			readFileSync(`/proc/self/task/${task}/status`, "utf8").match(
				/Cpus_allowed_list:\s*(\S+)/,
			)?.[1],
	);
	return { threads: lists.length, allowed: [...new Set(lists)] };
};

async function runProbe(data, [what, model]) {
	const loading = performance.now();
	const embedder = await loadEmbedder(model, modelDir(data, model), {
		threads: THREADS,
		batchSize: BATCH,
	});
	const loadMs = performance.now() - loading;
	const texts = queries().map((query) => query.q);

	if (what === "start") {
		await embedder.embed([texts[0]], "query");
		// Since the process began: the runtime, the packages, the model and one answer.
		return { startToFirstMs: performance.now(), loadMs };
	}
	if (what === "queries") {
		const idleRssMb = rss();
		await embedder.embed([texts[0]], "query");
		const times = [];
		for (let turn = 0; turn < 3; turn++)
			for (const text of texts) {
				const started = performance.now();
				await embedder.embed([text], "query");
				times.push(performance.now() - started);
			}
		times.sort((a, b) => a - b);
		return {
			queryMsMedian: median(times),
			queryMsP95: times[Math.floor(times.length * 0.95)],
			idleRssMb,
			peakRssMb: peakRss(),
			affinity: affinity(),
		};
	}
	if (what === "pieces") {
		const chosen = JSON.parse(readFileSync(SAMPLE, "utf8"));
		await embedder.embed(chosen.slice(0, 8), "passage");
		const started = performance.now();
		await embedder.embed(chosen, "passage");
		return {
			perSecond: (chosen.length * 1000) / (performance.now() - started),
			peakRssMb: peakRss(),
		};
	}
	throw new Error(`unknown probe: ${what}`);
}

const probe = (what, model) =>
	JSON.parse(
		execFileSync(
			process.execPath,
			[fileURLToPath(import.meta.url), "probe", what, model],
			{ encoding: "utf8", maxBuffer: 1 << 24 },
		)
			.trim()
			.split("\n")
			.at(-1),
	);

/** Takes a file out of the system's page cache, so that the next read of it comes from the disk. */
const dropCache = (file) =>
	execFileSync("dd", [`if=${file}`, "iflag=nocache", "count=0"], {
		stdio: "ignore",
	});

/** Processor time of this container, its child processes included. */
const ownSeconds = () =>
	Number(
		readFileSync("/sys/fs/cgroup/cpu.stat", "utf8").match(
			/usage_usec (\d+)/,
		)[1],
	) / 1e6;
const machine = () => cpuTicks(readFileSync("/proc/stat", "utf8"));

async function measure(data, model, turn, before) {
	return runStage(`speed-${model}-${turn}`, data, async () => {
		// Before the clock starts: making the eval set is no part of the measurement.
		const { pieces } = await evalSet(data);
		writeFileSync(SAMPLE, JSON.stringify(sample(pieces)));
		const started = performance.now();
		const [ticks, own] = [machine(), ownSeconds()];

		for (const name of readdirSync(modelDir(data, model)))
			dropCache(join(modelDir(data, model), name));
		const cold = probe("start", model);
		const warm = probe("start", model);
		const answering = probe("queries", model);
		const embedding = probe("pieces", model);

		return {
			model,
			turn: Number(turn),
			cpu: cpus()[0].model,
			threads: THREADS,
			batchSize: BATCH,
			affinity: answering.affinity,
			outside: {
				before: JSON.parse(before),
				cpusDuring: outsideCpus(
					ticks,
					machine(),
					ownSeconds() - own,
					(performance.now() - started) / 1000,
				),
			},
			values: {
				piecesPerSecond: round(embedding.perSecond),
				queryMsWarm: round(answering.queryMsMedian, 2),
				queryMsWarmP95: round(answering.queryMsP95, 2),
				startColdMs: round(cold.startToFirstMs, 0),
				startWarmMs: round(warm.startToFirstMs, 0),
				loadColdMs: round(cold.loadMs, 0),
				idleRssMb: answering.idleRssMb,
				peakRssAnsweringMb: answering.peakRssMb,
				peakRssEmbeddingMb: embedding.peakRssMb,
			},
		};
	});
}

const summary = (data) => {
	rmSync(join(data, "results", "speed.json"), { force: true });
	return runStage("speed", data, async () => {
		const runs = readdirSync(join(data, "results"))
			.filter((name) => /^speed-.*-\d+\.json$/.test(name))
			.map((name) =>
				JSON.parse(readFileSync(join(data, "results", name), "utf8")),
			);
		const failed = runs.filter((run) => run.failed);
		if (runs.length === 0 || failed.length > 0)
			throw new Error(`${failed.length} of ${runs.length} speed runs failed`);
		return {
			pieces: PIECES,
			batchSize: BATCH,
			outsideCpusDuringMost: Math.max(
				...runs.map((run) => run.outside.cpusDuring),
			),
			models: summarise(runs),
		};
	});
};

async function main() {
	const data = process.env.MEMORY_BENCH_DIR;
	if (!data)
		throw new Error("MEMORY_BENCH_DIR is not set; start this through run.sh");
	const [what, ...rest] = process.argv.slice(2);
	if (what === "probe") {
		console.log(JSON.stringify(await runProbe(data, rest)));
		return;
	}
	if (what !== "summary" && !(what in MODELS))
		throw new Error("usage: speed.mjs <model> <round> <load before> | summary");
	const result = await (what === "summary"
		? summary(data)
		: measure(data, what, ...rest));
	console.log(JSON.stringify(result));
	if (result.failed) process.exit(1);
}

await main();

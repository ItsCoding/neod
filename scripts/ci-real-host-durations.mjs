// Refreshes tests/integration-real/file-seconds.json, the list the sequencer splits the real-host files into shards by
// (tests/integration-real/name-sequencer.ts), from the logs of green full runs. Needs `gh`, signed in.
//   node scripts/ci-real-host-durations.mjs <run id> [<run id> ...]
// Take the last two or three green runs (`gh run list --workflow "Real host label" --status success`). Refresh it when the
// real-host shards drift apart; a file that is missing from the list counts as the median, so a new file needs no refresh.
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const REPO = "ItsCoding/neod";
const OUT = new URL(
	"../tests/integration-real/file-seconds.json",
	import.meta.url,
);

const runs = process.argv.slice(2);
if (runs.length === 0 || !runs.every((r) => /^\d+$/.test(r))) {
	console.error(
		"usage: node scripts/ci-real-host-durations.mjs <run id> [<run id> ...]",
	);
	process.exit(2);
}

const gh = (...args) =>
	execFileSync("gh", ["api", ...args], {
		encoding: "utf8",
		maxBuffer: 1 << 28,
	});

// A file's line of vitest's default reporter: ` ✓  integration-real  <path> (12 tests) 154641ms`, after the log's time stamp.
const FILE_LINE =
	/^(\S+Z) {2}\S\s+integration-real\s+(\S+\.test\.ts) \(\d+ test/;

const measured = new Map();
for (const run of runs) {
	const { jobs } = JSON.parse(
		gh(`repos/${REPO}/actions/runs/${run}/jobs?per_page=100`),
	);
	for (const job of jobs.filter((j) => /Real host \(\d+\//.test(j.name))) {
		const log = gh(
			"--allow-escape-sequences",
			`repos/${REPO}/actions/jobs/${job.id}/logs`,
		)
			// biome-ignore lint/suspicious/noControlCharactersInRegex: the colour codes of the log
			.replace(/\x1b\[[0-9;]*m/g, "")
			.split("\n");
		const start = log.findIndex((l) => /\sRUN\s+v\d/.test(l));
		if (start < 0) throw new Error(`run ${run}, ${job.name}: no vitest output`);
		// The files of a shard run one after another, so a file took the time since the line of the one before it (the
		// first one: since vitest started). That includes its hooks and its import.
		let before = Date.parse(log[start].split(" ")[0]);
		for (const line of log.slice(start + 1)) {
			const [, at, file] = FILE_LINE.exec(line) ?? [];
			if (!file) continue;
			const now = Date.parse(at);
			measured.set(file, [
				...(measured.get(file) ?? []),
				(now - before) / 1000,
			]);
			before = now;
		}
	}
}

// Runs without real-host shards (a run on main that reused an earlier one) or a changed log format: an empty list would
// make every file count the same, and the split would be lopsided without a word.
if (measured.size === 0)
	throw new Error(
		"no real-host test file in these runs: the list is not written",
	);

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const half = sorted.length >> 1;
	return sorted.length % 2
		? sorted[half]
		: (sorted[half - 1] + sorted[half]) / 2;
};
const list = Object.fromEntries(
	[...measured.keys()]
		.sort()
		.map((file) => [file, Math.round(median(measured.get(file)))]),
);
writeFileSync(OUT, `${JSON.stringify(list, null, "\t")}\n`);
console.log(`${measured.size} files from ${runs.length} runs`);

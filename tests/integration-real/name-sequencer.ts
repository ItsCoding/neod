import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { BaseSequencer, type TestSpecification } from "vitest/node";

const LEFTOVERS = "/zz-leftovers.test.ts";

/**
 * Measured seconds per real-host file, by path from the repository's root. Every shard reads this same checked-in list, so
 * all compute the same split. Refresh it with scripts/ci-real-host-durations.mjs (how is written there).
 */
const SECONDS: Record<string, number> = JSON.parse(
	readFileSync(new URL("./file-seconds.json", import.meta.url), "utf8"),
);

// by code units, not by locale: the split must not depend on the machine
const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Spreads the files over `count` shards, longest first, each onto the shard that has the least so far. A file that is not
 * in `seconds` counts as the median of the list; an entry of the list without a file does not matter.
 */
export function splitByDuration<T>(
	files: T[],
	count: number,
	pathOf: (file: T) => string,
	seconds: Record<string, number>,
): T[][] {
	const known = Object.values(seconds).sort((a, b) => a - b);
	const median = known[known.length >> 1] ?? 1;
	const timed = files
		.map((file) => {
			const path = pathOf(file);
			return { file, path, time: seconds[path] ?? median };
		})
		.sort((a, b) => b.time - a.time || byPath(a.path, b.path));
	const shards = Array.from({ length: count }, () => ({
		load: 0,
		files: [] as T[],
	}));
	for (const { file, time } of timed) {
		// the first of the least loaded ones
		const least = shards.reduce((best, s) => (s.load < best.load ? s : best));
		least.load += time;
		least.files.push(file);
	}
	return shards.map((s) => s.files);
}

/**
 * Runs the test files in the order of their paths. The real-host files share one dev target, and
 * `zz-leftovers.test.ts` must run after all of them; vitest's default order depends on earlier durations.
 *
 * With `--shard=i/n` (CI runs the real-host project in shards, one dev target each) the real-host files are split by their
 * measured duration (vitest's own split goes by a hash of the path, which left one shard with three times the work of
 * another). The leftovers check goes into every shard, last: it looks at the dev target of its own shard, so it has to run
 * next to the files that could leave something. The files of the other projects keep vitest's split.
 */
export default class NameSequencer extends BaseSequencer {
	override async shard(
		files: TestSpecification[],
	): Promise<TestSpecification[]> {
		const { root, shard } = this.ctx.config;
		if (!shard) return files;
		const leftovers = files.filter((f) => f.moduleId.endsWith(LEFTOVERS));
		const rest = files.filter((f) => !leftovers.includes(f));
		const real = rest.filter((f) => f.project.name === "integration-real");
		const others = rest.filter((f) => !real.includes(f));
		const mine = splitByDuration(
			real,
			shard.count,
			(f) => relative(root, f.moduleId).replaceAll("\\", "/"),
			SECONDS,
		)[shard.index - 1];
		return [...(await super.shard(others)), ...(mine ?? []), ...leftovers];
	}

	override async sort(
		files: TestSpecification[],
	): Promise<TestSpecification[]> {
		return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
	}
}

import { BaseSequencer, type TestSpecification } from "vitest/node";

const LEFTOVERS = "/zz-leftovers.test.ts";

/**
 * Runs the test files in the order of their paths. The real-host files share one dev target, and
 * `zz-leftovers.test.ts` must run after all of them; vitest's default order depends on earlier durations.
 *
 * With `--shard=i/n` (CI runs the real-host project in shards, one dev target each) the leftovers check goes into every
 * shard, last: it looks at the dev target of its own shard, so it has to run next to the files that could leave something.
 */
export default class NameSequencer extends BaseSequencer {
	override async shard(
		files: TestSpecification[],
	): Promise<TestSpecification[]> {
		const leftovers = files.filter((f) => f.moduleId.endsWith(LEFTOVERS));
		const rest = files.filter((f) => !leftovers.includes(f));
		return [...(await super.shard(rest)), ...leftovers];
	}

	override async sort(
		files: TestSpecification[],
	): Promise<TestSpecification[]> {
		return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
	}
}

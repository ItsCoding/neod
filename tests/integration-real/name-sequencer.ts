import { BaseSequencer, type TestSpecification } from "vitest/node";

/**
 * Runs the test files in the order of their paths. The real-host files share one dev target, and
 * `zz-leftovers.test.ts` must run after all of them; vitest's default order depends on earlier durations.
 */
export default class NameSequencer extends BaseSequencer {
	override async sort(
		files: TestSpecification[],
	): Promise<TestSpecification[]> {
		return [...files].sort((a, b) => a.moduleId.localeCompare(b.moduleId));
	}
}

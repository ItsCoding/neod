import { describe, expect, test } from "vitest";
import { chooseRemovals } from "./retention.js";
import type { BuildRow } from "./store.js";

const build = (number: number, over: Partial<BuildRow> = {}): BuildRow => ({
	id: `b${number}`,
	projectId: "p",
	number,
	state: "succeeded",
	startedAt: number,
	finishedAt: number + 1,
	imageId: `sha256:${String(number).padStart(64, "0")}`,
	sizeBytes: 1,
	filesCommit: null,
	filesNote: null,
	jobId: null,
	error: null,
	...over,
});

const none = {
	usedImageIds: new Set<string>(),
	deployedTags: new Set<string>(),
	latestImageId: null as string | null,
};

describe("chooseRemovals", () => {
	test("keeps the newest 5 succeeded builds and removes the older ones", () => {
		const builds = [1, 2, 3, 4, 5, 6, 7].map((n) => build(n));
		expect(chooseRemovals({ builds, keep: 5, ...none })).toEqual([2, 1]);
	});

	test("nothing goes while there are 5 or fewer", () => {
		const builds = [1, 2, 3].map((n) => build(n));
		expect(chooseRemovals({ builds, keep: 5, ...none })).toEqual([]);
	});

	test("a build whose image a running container uses stays besides the newest 5", () => {
		const builds = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => build(n));
		const used = new Set([builds[0]?.imageId ?? ""]);
		expect(
			chooseRemovals({ builds, keep: 5, ...none, usedImageIds: used }),
		).toEqual([3, 2]);
	});

	test("a build whose b<N> tag a deployed revision names stays", () => {
		const builds = [1, 2, 3, 4, 5, 6, 7].map((n) => build(n));
		expect(
			chooseRemovals({
				builds,
				keep: 5,
				...none,
				deployedTags: new Set(["b2"]),
			}),
		).toEqual([1]);
	});

	test("the build :latest points to stays even when it is old", () => {
		const builds = [1, 2, 3, 4, 5, 6, 7].map((n) => build(n));
		expect(
			chooseRemovals({
				builds,
				keep: 5,
				...none,
				latestImageId: builds[0]?.imageId ?? null,
			}),
		).toEqual([2]);
	});

	test("failed, cancelled, queued, running and removed builds are never chosen and do not count", () => {
		const builds = [
			build(1),
			build(2, { state: "failed", imageId: null }),
			build(3, { state: "cancelled", imageId: null }),
			build(4, { state: "removed" }),
			build(5, { state: "running", imageId: null }),
			build(6, { state: "queued", imageId: null }),
			build(7),
			build(8),
			build(9),
			build(10),
			build(11),
		];
		expect(chooseRemovals({ builds, keep: 5, ...none })).toEqual([1]);
	});

	test("two builds that share an image are both kept when a container uses it, the rest follows the 5", () => {
		const shared = `sha256:${"a".repeat(64)}`;
		const builds = [
			build(1, { imageId: shared }),
			build(2, { imageId: shared }),
			...[3, 4, 5, 6, 7, 8].map((n) => build(n)),
		];
		expect(
			chooseRemovals({
				builds,
				keep: 5,
				...none,
				usedImageIds: new Set([shared]),
			}),
		).toEqual([3]);
	});
});

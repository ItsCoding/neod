import { describe, expect, test } from "vitest";
import {
	ImageProjectCreateInput,
	ImageProjectNameNotNeos,
	isNeoWorkerImageRef,
	NEO_WORKER_IMAGE_LABELS,
} from "./image-projects.js";

describe("the names of neod's worker images", () => {
	test("the Takeout worker's name is neod's too, with any tag or digest, and no other", () => {
		for (const ref of [
			"local/neo-takeout",
			"local/neo-takeout:3beb8d00b25a",
			`local/neo-takeout@sha256:${"a".repeat(64)}`,
			"docker.io/local/neo-takeout:1",
			"index.docker.io/local/neo-takeout",
			`registry-1.docker.io/local/neo-takeout@sha256:${"a".repeat(64)}`,
			"docker.io/library/local/neo-takeout",
		])
			expect(isNeoWorkerImageRef(ref), ref).toBe(true);
		for (const ref of [
			"local/neo-takeout-x:1",
			"docker.io/local/neo-takeout-x:1",
			"ghcr.io/local/neo-takeout:1",
			"neo-takeout",
		])
			expect(isNeoWorkerImageRef(ref), ref).toBe(false);
		expect(
			ImageProjectCreateInput.safeParse({ name: "neo-takeout" }).success,
		).toBe(false);
		expect(ImageProjectNameNotNeos.safeParse("neo-takeout").success).toBe(
			false,
		);
		expect(ImageProjectNameNotNeos.safeParse("neo-takeout2").success).toBe(
			true,
		);
	});

	test("both workers' labels are the ones neod's prune leaves alone", () => {
		expect(NEO_WORKER_IMAGE_LABELS).toEqual([
			"neo.icloud.tag",
			"neo.takeout.tag",
		]);
	});
});

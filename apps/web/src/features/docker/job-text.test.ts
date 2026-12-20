import { describe, expect, it } from "vitest";
import { describeJobError, layerCaption, parseLayerProgress } from "./job-text";

describe("describeJobError", () => {
	it("says in words that a folder is missing and keeps the raw text for Details", () => {
		const error = describeJobError(
			"ENOENT: no such file or directory, mkdir '/srv/stacks/jellyfin'",
		);
		expect(error?.summary).toBe(
			"A folder or file that neod needs is missing on the host: /srv/stacks/jellyfin.",
		);
		expect(error?.details).toContain("ENOENT");
	});

	it("maps a full disk and refused access", () => {
		expect(describeJobError("write failed: ENOSPC")?.summary).toMatch(
			/out of disk space/,
		);
		expect(
			describeJobError("EACCES: permission denied, open '/x'")?.summary,
		).toBe("neod is not allowed to write /x.");
	});

	it("leaves a plain message as it is, without Details", () => {
		expect(describeJobError("The registry said no")).toEqual({
			summary: "The registry said no",
			details: null,
		});
		expect(describeJobError("  ")).toBeNull();
		expect(describeJobError(undefined)).toBeNull();
	});
});

describe("parseLayerProgress", () => {
	const lines = [
		"4f4fb700ef54: Pulling fs layer",
		"a1b2c3d4e5f6: Pulling fs layer",
		"9f8e7d6c5b4a: Already exists",
		"4f4fb700ef54: Downloading [==>   ]  12.3MB/45.6MB",
		"a1b2c3d4e5f6: Downloading [=>    ]  1MB/2MB",
		"4f4fb700ef54: Pull complete",
		"Digest: sha256:abc",
	];

	it("counts layers and the ones that are complete", () => {
		const progress = parseLayerProgress(lines);
		expect(progress?.layers).toBe(3);
		expect(progress?.done).toBe(2);
		expect(layerCaption(progress as NonNullable<typeof progress>)).toMatch(
			/^2 of 3 layers · /,
		);
	});

	it("is null when there are no layer lines", () => {
		expect(
			parseLayerProgress(["Pulling busybox", "Digest: sha256:abc"]),
		).toBeNull();
		expect(parseLayerProgress([])).toBeNull();
	});
});

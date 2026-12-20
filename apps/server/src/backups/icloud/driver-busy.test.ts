import { describe, expect, it } from "vitest";
import { assertICloudFree } from "./driver.js";

const jobs = (active: Record<string, unknown[]>) =>
	({
		activeParams: (kind: string) =>
			(active[kind] ?? []).map((params, i) => ({ id: `j${i}`, params })),
	}) as never;

describe("when iCloud may copy", () => {
	it("copies when nothing else writes its archive", () => {
		expect(() => assertICloudFree(jobs({}), "/srv/icloud")).not.toThrow();
	});

	it("does not copy while a Google Photos repair or its undo writes into the archive", () => {
		for (const kind of ["takeout.apply", "takeout.undo"])
			expect(() =>
				assertICloudFree(jobs({ [kind]: [{}] }), "/srv/icloud"),
			).toThrow(/Google Photos repair/);
	});

	it("does not copy while another iCloud job runs", () => {
		for (const kind of ["icloud.sync", "icloud.test"])
			expect(() =>
				assertICloudFree(jobs({ [kind]: [{}] }), "/srv/icloud"),
			).toThrow(/busy/);
	});

	it("a preview or an import only reads or writes elsewhere: iCloud copies", () => {
		for (const kind of ["takeout.plan", "takeout.audit", "takeout.import"])
			expect(() =>
				assertICloudFree(jobs({ [kind]: [{}] }), "/srv/icloud"),
			).not.toThrow();
	});
});

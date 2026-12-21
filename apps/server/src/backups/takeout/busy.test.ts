import { describe, expect, it } from "vitest";
import { assertTakeoutFree, icloudWriting, takeoutWriting } from "./busy.js";

const jobs = (active: Record<string, unknown[]>) => ({
	activeParams: (kind: string) =>
		(active[kind] ?? []).map((params, i) => ({ id: `j${i}`, params })),
});

describe("who may run", () => {
	it("allows a job when nothing runs", () => {
		expect(() =>
			assertTakeoutFree(jobs({}) as never, ["/srv/takeout/copy"]),
		).not.toThrow();
	});

	it("allows only one Google Photos job at a time, of any kind", () => {
		for (const kind of [
			"takeout.survey",
			"takeout.import",
			"takeout.folder",
			"takeout.close",
			"takeout.duplicates",
		])
			expect(() =>
				assertTakeoutFree(jobs({ [kind]: [{}] }) as never, []),
			).toThrow(/busy/);
	});

	it("waits for a folder backup or restore of the copy's folder, not of another", () => {
		const running = jobs({
			"folder.backup": [{ paths: ["/srv/takeout"] }],
		}) as never;
		expect(() => assertTakeoutFree(running, ["/srv/takeout/copy"])).toThrow(
			/folder backup or restore/,
		);
		expect(() => assertTakeoutFree(running, ["/mnt/neo/other"])).not.toThrow();
		const restoring = jobs({
			"folder.restore": [{ paths: ["/srv/takeout/copy"] }],
		}) as never;
		expect(() => assertTakeoutFree(restoring, ["/srv/takeout/copy"])).toThrow();
	});

	it("waits for iCloud only where the job reads its archive", () => {
		const running = jobs({ "icloud.sync": [{}] }) as never;
		expect(() => assertTakeoutFree(running, [])).not.toThrow();
		expect(() => assertTakeoutFree(running, [], { icloud: true })).toThrow(
			/iCloud/,
		);
	});

	it("waits for a move of the iCloud folders where the job reads or writes the archive", () => {
		const moving = jobs({ "icloud.move": [{}] }) as never;
		expect(() => assertTakeoutFree(moving, [])).not.toThrow();
		expect(() => assertTakeoutFree(moving, [], { icloud: true })).toThrow(
			/being moved/,
		);
	});

	it("counts a copy, a test and a move of the folders as iCloud writing (what a repair waits for)", () => {
		expect(icloudWriting(jobs({}) as never)).toBe(false);
		for (const kind of ["icloud.sync", "icloud.test", "icloud.move"])
			expect(icloudWriting(jobs({ [kind]: [{}] }) as never)).toBe(true);
	});

	it("tells a folder backup that an import is writing into its folder", () => {
		const running = jobs({
			"takeout.import": [{ archive: "/srv/takeout/copy" }],
		}) as never;
		expect(takeoutWriting(running, ["/srv/takeout"])).toBe(true);
		expect(takeoutWriting(running, ["/srv/other"])).toBe(false);
		expect(takeoutWriting(jobs({}) as never, ["/srv/takeout"])).toBe(false);
	});

	it("tells a folder backup that a repair writes into the copy or the iCloud archive", () => {
		for (const kind of ["takeout.apply", "takeout.undo"]) {
			const running = jobs({
				[kind]: [{ archive: "/srv/takeout/copy", icloud: "/mnt/neo/icloud" }],
			}) as never;
			expect(takeoutWriting(running, ["/srv/takeout"])).toBe(true);
			expect(takeoutWriting(running, ["/mnt/neo/icloud/Photos"])).toBe(true);
			expect(takeoutWriting(running, ["/srv/other"])).toBe(false);
		}
	});
});

describe("the jobs that write no file", () => {
	it("are not a write into the copy or the iCloud archive: a folder backup does not wait for them", () => {
		for (const kind of ["takeout.close", "takeout.duplicates"]) {
			const running = jobs({
				[kind]: [{ archive: "/srv/takeout/copy", icloud: "/mnt/neo/icloud" }],
			}) as never;
			expect(takeoutWriting(running, ["/srv/takeout"])).toBe(false);
			expect(takeoutWriting(running, ["/mnt/neo/icloud/Photos"])).toBe(false);
		}
	});
});

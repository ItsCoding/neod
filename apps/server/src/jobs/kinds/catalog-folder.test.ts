import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { catalogFolderJob } from "./catalog-folder.js";

let root: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-catalogfolder-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const mode = (path: string) => statSync(path).mode & 0o777;

function run(params: Record<string, unknown>) {
	const ctx = {
		params: catalogFolderJob.params.parse(params),
		signal: new AbortController().signal,
		step: () => {},
		progress: () => {},
		log: () => {},
	};
	return catalogFolderJob.run(
		ctx as unknown as Parameters<typeof catalogFolderJob.run>[0],
	);
}

describe("catalog.folder job", () => {
	test("makes one level at a time, 0755, and may write only below the location", async () => {
		const params = { root, rel: "data/gallery/photos" };
		expect(catalogFolderJob.readWritePaths?.(params)).toEqual([root]);
		const path = join(root, params.rel);
		const first = await run(params);
		// the folder itself, so that whoever changes its owner can tell it is still the one
		const { dev, ino } = statSync(path, { bigint: true });
		const created = ["data", "data/gallery", "data/gallery/photos"].map((l) =>
			join(root, l),
		);
		expect(first).toEqual({ path, id: `${dev}:${ino}`, created });
		for (const level of ["data", "data/gallery", "data/gallery/photos"])
			expect(mode(join(root, level)), level).toBe(0o755);
		// again: nothing to do, and it says that the folder was not its own
		expect(await run(params)).toEqual({ path, id: null, created: [] });
	});

	test("a folder that is there stays as it is", async () => {
		mkdirSync(join(root, "keep"));
		chmodSync(join(root, "keep"), 0o700);
		await run({ root, rel: "keep/new" });
		expect(mode(join(root, "keep"))).toBe(0o700);
	});

	test("refuses a link, at any level", async () => {
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "neo-outside-")));
		symlinkSync(outside, join(root, "link"));
		await expect(run({ root, rel: "link/a" })).rejects.toThrow(/link/);
		await expect(run({ root, rel: "link" })).rejects.toThrow(/link/);
		expect(() => statSync(join(outside, "a"))).toThrow();
		rmSync(outside, { recursive: true, force: true });
	});

	test("refuses a file in the way", async () => {
		writeFileSync(join(root, "file"), "x");
		await expect(run({ root, rel: "file/a" })).rejects.toThrow(/not a folder/);
		await expect(run({ root, rel: "file" })).rejects.toThrow(/not a folder/);
	});

	test("says when neod may not write there", async () => {
		if (process.getuid?.() === 0) return;
		chmodSync(root, 0o500);
		try {
			await expect(run({ root, rel: "a" })).rejects.toThrow(
				/neod may not make folders/,
			);
		} finally {
			chmodSync(root, 0o700);
		}
	});

	test("removes a folder only while it is empty", async () => {
		mkdirSync(join(root, "a/b"), { recursive: true });
		writeFileSync(join(root, "a/b/file"), "x");
		for (const rel of ["a/b", "a"])
			expect(await run({ root, rel, remove: true })).toEqual({
				removed: false,
			});
		rmSync(join(root, "a/b/file"));
		for (const rel of ["a/b", "a"])
			expect(await run({ root, rel, remove: true })).toEqual({
				removed: true,
			});
		expect(() => statSync(join(root, "a"))).toThrow();
		// gone already: nothing to do
		expect(await run({ root, rel: "a/b", remove: true })).toEqual({
			removed: false,
		});
	});

	test("removes nothing through a link, and not the link", async () => {
		const outside = realpathSync(mkdtempSync(join(tmpdir(), "neo-outside-")));
		mkdirSync(join(outside, "empty"));
		symlinkSync(outside, join(root, "link"));
		for (const rel of ["link/empty", "link"])
			await expect(run({ root, rel, remove: true })).rejects.toThrow(/link/);
		expect(statSync(join(outside, "empty")).isDirectory()).toBe(true);
		rmSync(outside, { recursive: true, force: true });
	});

	test("parameters that could leave the location are refused", () => {
		for (const rel of ["", "..", "a/../b", "/abs", "a//b", "a/./b", "a/$x"])
			expect(() => catalogFolderJob.params.parse({ root, rel }), rel).toThrow();
		expect(() =>
			catalogFolderJob.params.parse({ root: "relative", rel: "a" }),
		).toThrow();
	});
});

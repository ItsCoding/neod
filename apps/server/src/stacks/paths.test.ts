import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { browsePaths, checkDirectorySource, resolveInside } from "./paths.js";

let root: string;
beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "neo-paths-")));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const dir = (...parts: string[]) => {
	const path = join(root, ...parts);
	mkdirSync(path, { recursive: true });
	return path;
};

describe("resolveInside", () => {
	test("a plain relative name resolves", async () => {
		dir("a");
		writeFileSync(join(root, "a", "f"), "x");
		expect(await resolveInside(root, "a/f")).toBe(join(root, "a", "f"));
	});

	test(".. is refused", async () => {
		await expect(resolveInside(dir("p"), "../x")).rejects.toThrow(/leaves/);
	});

	test("a symlink out of the folder is refused", async () => {
		const p = dir("p");
		symlinkSync("/etc", join(p, "link"));
		await expect(resolveInside(p, "link/passwd")).rejects.toThrow(/link/);
	});

	test("a link to nowhere is refused, not taken for a new file", async () => {
		const p = dir("dangling");
		symlinkSync("/nonexistent/target", join(p, "compose.yaml"));
		await expect(resolveInside(p, "compose.yaml")).rejects.toThrow(
			/link to nowhere/,
		);
	});

	test("a missing last part is judged by its folder", async () => {
		const p = dir("p");
		expect(await resolveInside(p, "new.txt")).toBe(join(p, "new.txt"));
	});
});

describe("checkDirectorySource", () => {
	test("a folder with compose.yaml is accepted", async () => {
		const d = dir("srv", "app");
		writeFileSync(join(d, "compose.yaml"), "services: {}\n");
		expect(await checkDirectorySource(d, { roots: [root] })).toEqual({
			composeFile: "compose.yaml",
		});
	});

	test("docker-compose.yml is found when it is the only one", async () => {
		const d = dir("app2");
		writeFileSync(join(d, "docker-compose.yml"), "services: {}\n");
		expect((await checkDirectorySource(d, { roots: [root] })).composeFile).toBe(
			"docker-compose.yml",
		);
	});

	test("a directory without a compose file is INVALID", async () => {
		await expect(
			checkDirectorySource(dir("empty"), { roots: [root] }),
		).rejects.toThrow(/no compose file/);
	});

	test("/home/user/stacks is refused with the ProtectHome message", async () => {
		await expect(checkDirectorySource("/home/user/stacks")).rejects.toThrow(
			/ProtectHome.*\/srv\/stacks/,
		);
	});

	test("a folder outside the roots is refused", async () => {
		const d = dir("x");
		writeFileSync(join(d, "compose.yaml"), "services: {}\n");
		await expect(
			checkDirectorySource(d, { roots: [join(root, "other")] }),
		).rejects.toThrow(/must be below/);
	});

	test("a symlink to /etc inside a directory source is refused", async () => {
		const d = dir("linked");
		symlinkSync("/etc/hosts", join(d, "compose.yaml"));
		await expect(checkDirectorySource(d, { roots: [root] })).rejects.toThrow();
	});

	test("a symlinked folder that leads out of the roots is refused", async () => {
		const outside = mkdtempSync(join(tmpdir(), "neo-paths-out-"));
		try {
			writeFileSync(join(outside, "compose.yaml"), "services: {}\n");
			const allowed = dir("allowed");
			symlinkSync(outside, join(allowed, "sneak"));
			await expect(
				checkDirectorySource(join(allowed, "sneak"), { roots: [allowed] }),
			).rejects.toThrow(/must be below/);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test("a folder of an image project is not a stack folder", async () => {
		const d = dir("srv", ".images", "hello");
		writeFileSync(join(d, "compose.yaml"), "services: {}\n");
		await expect(checkDirectorySource(d, { roots: [root] })).rejects.toThrow(
			/image project/,
		);
	});

	test("a folder that does not exist is INVALID", async () => {
		await expect(
			checkDirectorySource(join(root, "nope"), { roots: [root] }),
		).rejects.toThrow(/does not exist/);
	});
});

describe("browsePaths", () => {
	test("lists folders first and marks compose projects", async () => {
		const d = dir("browse");
		dir("browse", "proj");
		writeFileSync(join(d, "proj", "compose.yml"), "services: {}\n");
		dir("browse", "plain");
		writeFileSync(join(d, "notes.txt"), "hello");
		const out = await browsePaths(d, { roots: [root] });
		expect(out.map((e) => [e.name, e.dir, e.composeFile])).toEqual([
			["plain", true, null],
			["proj", true, "compose.yml"],
			["notes.txt", false, null],
		]);
		expect(out[2]?.sizeBytes).toBe(5);
	});

	// the picker and the wizard find the folder's compose file among the files of this answer (`composeFileIn`)
	test("names a compose file among the files of a folder", async () => {
		const d = dir("app");
		writeFileSync(join(d, "compose.yaml"), "services: {}\n");
		writeFileSync(join(d, "notes.txt"), "hello");
		const out = await browsePaths(d, { roots: [root] });
		const found = out.find((e) => !e.dir && e.composeFile)?.composeFile;
		expect(found).toBe(
			(await checkDirectorySource(d, { roots: [root] })).composeFile,
		);
		expect(out.find((e) => e.name === "notes.txt")?.composeFile).toBeNull();
	});

	test("/var/lib/neo is never listed", async () => {
		await expect(browsePaths("/var/lib/neo")).rejects.toThrow();
		await expect(
			browsePaths("/var/lib/neo", { roots: ["/var/lib"] }),
		).rejects.toThrow(/cannot be browsed/);
	});

	test("the folder of the image projects is not listed", async () => {
		const d = dir("stacks");
		dir("stacks", "app");
		dir("stacks", ".images", "hello");
		const out = await browsePaths(d, { roots: [root] });
		expect(out.map((e) => e.name)).toEqual(["app"]);
	});

	test("a link out of the roots is not listed", async () => {
		const d = dir("withlink");
		symlinkSync("/etc", join(d, "etc-link"));
		dir("withlink", "ok");
		const out = await browsePaths(d, { roots: [root] });
		expect(out.map((e) => e.name)).toEqual(["ok"]);
	});

	test("a folder outside the roots cannot be browsed", async () => {
		await expect(browsePaths("/etc")).rejects.toThrow(/cannot be browsed/);
	});

	test("/ lists the roots that exist", async () => {
		const out = await browsePaths("/", {
			roots: [root, "/definitely/missing"],
		});
		expect(out).toHaveLength(1);
	});
});

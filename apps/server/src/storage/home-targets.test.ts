// The login user's home folder, reached only through the file helper (which runs as that user), on real temp folders.
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createLocalExecutor } from "../files/executor.js";
import { FilesFailure, FilesService } from "../files/service.js";
import { HomeTargets } from "./home-targets.js";

let root = "";
let service: FilesService;
/** The home folder of the test: a folder of the temp root, so the helper's `home` answer ("/") is replaced. */
const HOME = "/home/user";
const at = (path: string) => join(root, path);

const files = () => ({
	home: async () => ({
		home: HOME,
		user: "tester",
		uid: 1000,
		gid: 1001,
		maxUploadBytes: 1,
		places: [],
	}),
	stat: service.stat.bind(service),
	create: service.create.bind(service),
	statfs: service.statfs.bind(service),
	list: service.list.bind(service),
});

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-home-targets-"));
	mkdirSync(at("home/user"), { recursive: true });
	mkdirSync(at("outside"), { recursive: true });
	service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const targets = () => new HomeTargets({ files: files() });
const refused = async (run: Promise<unknown>) => {
	try {
		await run;
		return "ok";
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
};

describe("home", () => {
	test("is the login user's home with its uid and gid", async () => {
		expect(await targets().home()).toEqual({
			path: HOME,
			uid: 1000,
			gid: 1001,
		});
	});

	test("a helper that does not say who it runs as is refused", async () => {
		const old = new HomeTargets({
			files: {
				...files(),
				home: async () => ({
					home: HOME,
					user: "tester",
					maxUploadBytes: 1,
					places: [],
				}),
			},
		});
		expect(await refused(old.home())).toMatch(/uid/);
	});

	test("a home that is not an absolute plain path is refused", async () => {
		for (const bad of ["relative", "/home/../root", "/home//user", ""]) {
			const odd = new HomeTargets({
				files: {
					...files(),
					home: async () => ({
						home: bad,
						user: "tester",
						uid: 1,
						gid: 1,
						maxUploadBytes: 1,
						places: [],
					}),
				},
			});
			expect(await refused(odd.home()), bad).not.toBe("ok");
		}
	});
});

describe("prepare", () => {
	test("creates nested folders one level at a time and is a no-op the second time", async () => {
		const first = await targets().prepare("Pictures/iCloud");
		expect(first.path).toBe(`${HOME}/Pictures/iCloud`);
		expect(first.dev).toMatch(/^\d+$/);
		expect(first.freeBytes).toBeGreaterThanOrEqual(0);
		expect(lstatSync(at("home/user/Pictures/iCloud")).isDirectory()).toBe(true);
		const before = lstatSync(at("home/user/Pictures")).mtimeMs;
		const second = await targets().prepare("Pictures/iCloud");
		expect(second.path).toBe(first.path);
		expect(lstatSync(at("home/user/Pictures")).mtimeMs).toBe(before);
	});

	test("an existing folder and what is in it are left alone", async () => {
		mkdirSync(at("home/user/Documents"));
		writeFileSync(at("home/user/Documents/a.txt"), "keep");
		await targets().prepare("Documents");
		expect(existsSync(at("home/user/Documents/a.txt"))).toBe(true);
	});

	test("refuses the home folder itself, a leading or trailing slash, an empty segment", async () => {
		const t = targets();
		for (const bad of ["", "/", "/Documents", "Documents/", "a//b", "."]) {
			expect(await refused(t.prepare(bad)), JSON.stringify(bad)).not.toBe("ok");
		}
	});

	test("refuses .., a dot segment (except .neo) and odd names", async () => {
		const t = targets();
		for (const bad of [
			"..",
			"../outside",
			"Documents/..",
			"Documents/../../outside",
			".ssh",
			"Documents/.hidden",
			".config/neo",
			"Documents/.neo",
			"a\nb",
			"a\0b",
			"x".repeat(256),
		]) {
			expect(await refused(t.prepare(bad)), JSON.stringify(bad)).not.toBe("ok");
		}
		expect(existsSync(at("outside/x"))).toBe(false);
		expect(existsSync(at("home/user/.ssh"))).toBe(false);
	});

	test("allows .neo at the top, made private (0700)", async () => {
		const made = await targets().prepare(".neo/uploads");
		expect(made.path).toBe(`${HOME}/.neo/uploads`);
		expect(lstatSync(at("home/user/.neo")).mode & 0o777).toBe(0o700);
		expect(lstatSync(at("home/user/.neo/uploads")).mode & 0o777).toBe(0o700);
	});

	test("allows at most 8 segments", async () => {
		await targets().prepare("a/b/c/d/e/f/g/h");
		expect(await refused(targets().prepare("a/b/c/d/e/f/g/h/i"))).not.toBe(
			"ok",
		);
	});

	test("refuses a link in the middle, and a link as the last segment, and makes nothing", async () => {
		symlinkSync(at("outside"), at("home/user/Pictures"));
		const t = targets();
		expect(await refused(t.prepare("Pictures/iCloud"))).toMatch(/link/);
		expect(existsSync(at("outside/iCloud"))).toBe(false);
		expect(await refused(t.prepare("Pictures"))).toMatch(/link/);
	});

	test("refuses a segment that is a file", async () => {
		writeFileSync(at("home/user/Documents"), "not a folder");
		expect(await refused(targets().prepare("Documents/x"))).toMatch(/folder/);
	});

	test("a folder that appears between the look and the make is accepted, a link that appears is not", async () => {
		const t = new HomeTargets({
			files: {
				...files(),
				// The first stat says "not there"; before the create, another process makes a link of that name.
				stat: vi
					.fn()
					.mockRejectedValueOnce(new FilesFailure("NOT_FOUND", "gone"))
					.mockImplementation(service.stat.bind(service)),
			},
		});
		symlinkSync(at("outside"), at("home/user/Pictures"));
		expect(await refused(t.prepare("Pictures"))).toMatch(/link|exists/i);
	});
});

describe("check", () => {
	test("says whether a folder exists and what it is on, and never creates", async () => {
		mkdirSync(at("home/user/Pictures"));
		const t = targets();
		const there = await t.check(`${HOME}/Pictures`);
		expect(there.exists).toBe(true);
		expect(there.dev).toMatch(/^\d+$/);
		expect(there.freeBytes).toBeGreaterThanOrEqual(0);
		expect(await t.check(`${HOME}/Nope`)).toEqual({
			exists: false,
			dev: null,
			freeBytes: null,
		});
		expect(existsSync(at("home/user/Nope"))).toBe(false);
	});

	test("a path outside the home folder is looked at too (a share), also without creating", async () => {
		mkdirSync(at("mnt/neo/private"), { recursive: true });
		const t = targets();
		expect((await t.check("/mnt/neo/private")).exists).toBe(true);
		expect((await t.check("/mnt/neo/other")).exists).toBe(false);
	});

	test("a link below the home folder is refused", async () => {
		symlinkSync(at("outside"), at("home/user/Pictures"));
		expect(await refused(targets().check(`${HOME}/Pictures`))).toMatch(/link/);
		expect(await refused(targets().check(`${HOME}/Pictures/x`))).toMatch(
			/link/,
		);
	});

	test("refuses a path that is not absolute and plain", async () => {
		const t = targets();
		for (const bad of ["Documents", `${HOME}/../outside`, `${HOME}//x`, ""]) {
			expect(await refused(t.check(bad)), bad).not.toBe("ok");
		}
	});

	test("refuses a dot folder below the home folder, except .neo", async () => {
		mkdirSync(at("home/user/.ssh"));
		mkdirSync(at("home/user/.neo"));
		const t = targets();
		expect(await refused(t.check(`${HOME}/.ssh`))).not.toBe("ok");
		expect((await t.check(`${HOME}/.neo`)).exists).toBe(true);
	});
});

describe("isInsideHome", () => {
	test("is true below the home folder only, not for the folder itself or a neighbour", async () => {
		const t = targets();
		expect(await t.isInsideHome(`${HOME}/Pictures`)).toBe(true);
		expect(await t.isInsideHome(`${HOME}/Pictures/iCloud`)).toBe(true);
		expect(await t.isInsideHome(HOME)).toBe(false);
		expect(await t.isInsideHome(`${HOME}-other/x`)).toBe(false);
		expect(await t.isInsideHome("/home/other/x")).toBe(false);
		expect(await t.isInsideHome("/mnt/neo/private/x")).toBe(false);
		expect(await t.isInsideHome(`${HOME}/../other`)).toBe(false);
		expect(await t.isInsideHome("relative")).toBe(false);
	});
});

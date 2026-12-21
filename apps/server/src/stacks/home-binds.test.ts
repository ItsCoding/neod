// Home binds for stacks, on real temp folders reached only through the file helper (the home folder is /home/user inside it).
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { HomeTargets } from "../storage/home-targets.js";
import { HomeBinds, homeClass, plainPath } from "./home-binds.js";

const HOME = "/home/user";
let root = "";
let service: FilesService;
const at = (path: string) => join(root, path);

const filesWith = (home: string) => ({
	home: async () => ({
		home,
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
const binds = (home = HOME) =>
	new HomeBinds({ targets: new HomeTargets({ files: filesWith(home) }) });

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-home-binds-"));
	mkdirSync(at("home/user/Pictures"), { recursive: true });
	mkdirSync(at("home/user/Pictures/2024"), { recursive: true });
	mkdirSync(at("home/user/.ssh"), { recursive: true });
	mkdirSync(at("home/user/Pictures/.thumbs"), { recursive: true });
	mkdirSync(at("home/other/Pictures"), { recursive: true });
	mkdirSync(at("etc"), { recursive: true });
	service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const problemOf = async (path: string) =>
	(await binds().verdict(HOME, path))?.problem ?? "none";

describe("homeClass", () => {
	test("tells the home folder, what is below it and another home apart, after `..`", () => {
		expect(homeClass(HOME, "/home/user")).toBe("self");
		expect(homeClass(HOME, "/home/user/")).toBe("self");
		expect(homeClass(HOME, "/home/user/Pictures")).toBe("own");
		expect(homeClass(HOME, "/home/user/Pictures/../Documents")).toBe("own");
		expect(homeClass(HOME, "/home/user/Pictures/../..")).toBe("other");
		expect(homeClass(HOME, "/home/user/../other/x")).toBe("other");
		expect(homeClass(HOME, "/home")).toBe("other");
		expect(homeClass(HOME, "/home/username/x")).toBe("other");
		expect(homeClass(HOME, "/srv/data")).toBeNull();
		expect(homeClass(HOME, "/media/usb")).toBeNull();
		expect(homeClass(HOME, "relative/path")).toBeNull();
	});

	test("plainPath resolves `..` and drops a trailing slash", () => {
		expect(plainPath("/home/user/Pictures/../.ssh/")).toBe("/home/user/.ssh");
	});
});

describe("HomeBinds.verdict", () => {
	test("a folder below the home folder is allowed, and says whether it is there", async () => {
		expect(await binds().verdict(HOME, `${HOME}/Pictures`)).toEqual({
			problem: null,
			exists: true,
		});
		expect(await binds().verdict(HOME, `${HOME}/Pictures/2024`)).toEqual({
			problem: null,
			exists: true,
		});
		expect(await binds().verdict(HOME, `${HOME}/Music`)).toEqual({
			problem: null,
			exists: false,
		});
	});

	test("a path that is not in a home folder has no verdict", async () => {
		expect(await binds().verdict(HOME, "/srv/data")).toBeNull();
	});

	test("the home folder itself is refused", async () => {
		expect(await problemOf(HOME)).toMatch(/home folder itself/);
		expect(await problemOf(`${HOME}/`)).toMatch(/home folder itself/);
		expect(await problemOf(`${HOME}/Pictures/..`)).toMatch(
			/home folder itself/,
		);
	});

	test("a dot folder is refused, at any level and also when written through `..`", async () => {
		expect(await problemOf(`${HOME}/.ssh`)).toMatch(/dot/);
		expect(await problemOf(`${HOME}/.neo/uploads`)).toMatch(/dot/);
		expect(await problemOf(`${HOME}/Pictures/.thumbs`)).toMatch(/dot/);
		expect(await problemOf(`${HOME}/Pictures/../.ssh`)).toMatch(/dot/);
		expect(await problemOf(`${HOME}/Pictures/.thumbs/x`)).toMatch(/dot/);
	});

	test("another user's home, and a path that climbs out of the home with `..`, are refused", async () => {
		expect(await problemOf("/home/other/Pictures")).toMatch(/another/);
		expect(await problemOf("/home/other")).toMatch(/another/);
		expect(await problemOf("/home")).toMatch(/another/);
		expect(await problemOf(`${HOME}/Pictures/../../other/Pictures`)).toMatch(
			/another/,
		);
		expect(await problemOf(`${HOME}/../other`)).toMatch(/another/);
	});

	test("a link on the way is refused: the last level, a level in the middle, and one that leaves the home", async () => {
		symlinkSync(at("etc"), at("home/user/Pictures/x"));
		symlinkSync(at("home/user/Pictures"), at("home/user/Photos"));
		symlinkSync(at("home/other/Pictures"), at("home/user/Pictures/2024/other"));
		expect(await problemOf(`${HOME}/Pictures/x`)).toMatch(/link/);
		expect(await problemOf(`${HOME}/Pictures/x/passwd`)).toMatch(/link/);
		// a link to a folder inside the home is a link as well: Docker would follow it at every start
		expect(await problemOf(`${HOME}/Photos`)).toMatch(/link/);
		expect(await problemOf(`${HOME}/Photos/2024`)).toMatch(/link/);
		expect(await problemOf(`${HOME}/Pictures/2024/other`)).toMatch(/link/);
		// the folders next to the links are still fine
		expect(await problemOf(`${HOME}/Pictures/2024`)).toBe("none");
	});

	test("a link inside an otherwise allowed path is refused through `..` as well", async () => {
		symlinkSync(at("etc"), at("home/user/Pictures/x"));
		expect(await problemOf(`${HOME}/Pictures/../Pictures/x`)).toMatch(/link/);
	});

	test("a dangling link is refused", async () => {
		symlinkSync(at("home/user/nowhere"), at("home/user/Pictures/gone"));
		expect(await problemOf(`${HOME}/Pictures/gone`)).toMatch(/link/);
	});

	test("a file is not a folder", async () => {
		const files = filesWith(HOME);
		await files.create(`${HOME}/Pictures/note.txt`, "file");
		expect(await problemOf(`${HOME}/Pictures/note.txt`)).toMatch(
			/not a folder/,
		);
	});

	test("a file helper that fails is a refusal, with no detail of its own", async () => {
		const broken = new HomeBinds({
			targets: {
				home: async () => ({ path: HOME, uid: 1, gid: 1 }),
				check: async () => {
					throw new Error("boom at /secret/place");
				},
			},
		});
		expect(await broken.verdict(HOME, `${HOME}/Pictures`)).toEqual({
			problem: "the folder could not be looked at",
			exists: false,
		});
	});
});

describe("HomeBinds.folder and report", () => {
	test("the home folder is the file helper's; `/` (the mock host) and a helper that fails mean none", async () => {
		expect(await binds().folder()).toBe(HOME);
		expect(await binds("/").folder()).toBeNull();
		const down = new HomeBinds({
			targets: {
				home: async () => {
					throw new Error("no helper");
				},
				check: async () => ({ exists: false, dev: null, freeBytes: null }),
			},
		});
		expect(await down.folder()).toBeNull();
		expect(await down.report([`${HOME}/Pictures`])).toBeNull();
	});

	test("the report holds a verdict for each home path, by the path as it is written, and none for the others", async () => {
		const report = await binds().report([
			`${HOME}/Pictures`,
			`${HOME}/Pictures/`,
			`${HOME}/Pictures/../.ssh`,
			"/srv/data",
			"/home/other/x",
			"relative",
		]);
		expect(report?.folder).toBe(HOME);
		expect(Object.keys(report?.verdicts ?? {}).sort()).toEqual([
			"/home/other/x",
			`${HOME}/.ssh`,
			`${HOME}/Pictures`,
		]);
		expect(report?.verdicts[`${HOME}/Pictures`]?.problem).toBeNull();
		expect(report?.verdicts[`${HOME}/.ssh`]?.problem).toMatch(/dot/);
	});
});

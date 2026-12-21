// "Your files" in the App Store: the home folder as a location, and the folders below it, reached only through the file helper
// (a temp root where /home/user is the home folder).
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogApp, FolderChoice } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createLocalExecutor } from "../files/executor.js";
import { FilesService } from "../files/service.js";
import { HomeBinds } from "../stacks/home-binds.js";
import { HomeTargets } from "../storage/home-targets.js";
import {
	assertHomeFolders,
	homePlace,
	makeHomeFolder,
} from "./home-folders.js";
import { HOME_LOCATION, listLocations, locationOf } from "./locations.js";
import { makeNewFolders, type NewFolderDeps } from "./new-folders.js";

const HOME = "/home/user";
let root = "";
let targets: HomeTargets;
let binds: HomeBinds;
const inRoot = (path: string) => join(root, path);

function targetsFor(home: string) {
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root, user: "tester" }),
	});
	return new HomeTargets({
		files: {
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
		},
	});
}

beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-catalog-home-"));
	for (const dir of [
		"home/user/Pictures",
		"home/user/Pictures/.thumbs",
		"home/user/.ssh",
		"home/other/Pictures",
		"etc",
		"srv/data",
	])
		mkdirSync(inRoot(dir), { recursive: true });
	symlinkSync(inRoot("etc"), inRoot("home/user/Pictures/x"));
	targets = targetsFor(HOME);
	binds = new HomeBinds({ targets });
});
afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const sources = (home: HomeTargets | undefined, localRoot: string) => ({
	localRoot,
	storage: undefined,
	helper: { call: async () => ({}) } as never,
	home,
});

describe("the locations", () => {
	test("Your files (the home folder) comes first, with its free space, then the local disk", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		expect(list.map((l) => [l.id, l.label, l.path])).toEqual([
			[HOME_LOCATION, "Your files (home folder)", HOME],
			["local", "This server (local disk)", inRoot("srv/data")],
		]);
		expect(typeof list[0]?.freeBytes).toBe("number");
	});

	test("the local disk (/srv/data) is not offered when that folder is not there", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/missing")));
		expect(list.map((l) => l.id)).toEqual([HOME_LOCATION]);
	});

	test("the mock host offers the local disk although the machine that runs it has no /srv/data", async () => {
		const list = await listLocations({
			...sources(undefined, inRoot("srv/missing")),
			localAlways: true,
		});
		expect(list.map((l) => l.id)).toEqual(["local"]);
	});

	test("no home folder (the mock host's `/`, no file helper, a helper that fails): no Your files", async () => {
		const down = new HomeTargets({
			files: {
				home: async () => {
					throw new Error("down");
				},
				stat: async () => {
					throw new Error("down");
				},
				create: async () => {
					throw new Error("down");
				},
				statfs: async () => {
					throw new Error("down");
				},
				list: async () => {
					throw new Error("down");
				},
			},
		});
		for (const home of [targetsFor("/"), undefined, down]) {
			const list = await listLocations(sources(home, inRoot("srv/data")));
			expect(list.map((l) => l.id)).toEqual(["local"]);
		}
	});

	test("a folder below the home is in the home location; the home itself is not", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		expect(locationOf(list, `${HOME}/Pictures`)?.id).toBe(HOME_LOCATION);
		expect(locationOf(list, HOME)).toBeNull();
		expect(homePlace(list, `${HOME}/Pictures/Immich`)?.rel).toBe(
			"Pictures/Immich",
		);
		expect(homePlace(list, inRoot("srv/data/x"))).toBeNull();
	});
});

describe("the chosen folders in the home", () => {
	const choices = (...paths: string[]): FolderChoice[] =>
		paths.map((path, i) => ({ id: `f${i}`, path }) as FolderChoice);

	test("a folder below the home is allowed, also one that is not there yet; another location is not asked", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		await expect(
			assertHomeFolders(
				choices(
					`${HOME}/Pictures`,
					`${HOME}/Pictures/New`,
					inRoot("srv/data/a"),
				),
				list,
				binds,
			),
		).resolves.toBeUndefined();
	});

	test.each([
		["a dot folder", `${HOME}/.ssh`],
		["neod's dot folder", `${HOME}/.neo/uploads`],
		["a dot folder below an allowed one", `${HOME}/Pictures/.thumbs`],
		["a link inside an allowed path", `${HOME}/Pictures/x`],
		["a link, written through `..`", `${HOME}/Pictures/../Pictures/x`],
	])("is refused: %s", async (_why, path) => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		await expect(
			assertHomeFolders(choices(path), list, binds),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	test("the home itself and another user's home are no home location, so the plain rules refuse them", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		expect(locationOf(list, HOME)).toBeNull();
		expect(locationOf(list, "/home/other/Pictures")).toBeNull();
		expect(locationOf(list, `${HOME}/../other/Pictures`)).toBeNull();
	});

	test("without a file helper a home folder is refused, never let through", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		await expect(
			assertHomeFolders(choices(`${HOME}/Pictures`), list, undefined),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("New folder below Your files", () => {
	test("is made as the login user, below the home, one level at a time", async () => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		const home = list[0];
		if (!home) throw new Error("no home location");
		await expect(
			makeHomeFolder(targets, binds, home, "Pictures/Immich"),
		).resolves.toBe(`${HOME}/Pictures/Immich`);
		expect(existsSync(inRoot("home/user/Pictures/Immich"))).toBe(true);
		// a second time is a no-op
		await expect(
			makeHomeFolder(targets, binds, home, "Pictures/Immich"),
		).resolves.toBe(`${HOME}/Pictures/Immich`);
	});

	test.each([
		"",
		".ssh",
		"Pictures/.thumbs",
		".neo/x",
		"../other",
		"Pictures/../../other",
		"a//b",
		"$HOME/x",
		"Pictures/x/inside",
	])("refuses %j", async (rel) => {
		const list = await listLocations(sources(targets, inRoot("srv/data")));
		const home = list[0];
		if (!home) throw new Error("no home location");
		await expect(
			makeHomeFolder(targets, binds, home, rel),
		).rejects.toMatchObject({
			code: expect.stringMatching(/INVALID|UNAVAILABLE/),
		});
		expect(existsSync(inRoot("home/other/inside"))).toBe(false);
	});
});

describe("makeNewFolders for a folder in the home", () => {
	const app = { folders: [] } as unknown as CatalogApp;
	async function run(path: string, home: HomeTargets | null = targets) {
		const locations = await listLocations(sources(targets, inRoot("srv/data")));
		const audited: string[] = [];
		const created: { root: string; path: string }[] = [];
		const deps = {
			jobs: {
				start: async () => {
					throw new Error("no job may run for a folder in the home");
				},
			},
			docker: {
				runOnce: async () => {
					throw new Error("no container may run for a folder in the home");
				},
			},
			locations,
			home: home ?? undefined,
			audit: (action: string, target: string) =>
				audited.push(`${action} ${target}`),
			onError: () => {},
		} as unknown as NewFolderDeps;
		const warnings = await makeNewFolders(
			deps,
			app,
			{ name: "photos", folders: [{ id: "f", path } as FolderChoice] },
			{},
			created,
		);
		return { warnings, audited, created };
	}

	test("is made through the file helper, audited, never given away, never taken away again", async () => {
		const { warnings, audited, created } = await run(`${HOME}/Pictures/Immich`);
		expect(warnings).toEqual([]);
		expect(existsSync(inRoot("home/user/Pictures/Immich"))).toBe(true);
		expect(audited).toEqual([`catalog.folder ${HOME}/Pictures/Immich`]);
		// a failed install does not delete in the owner's home folder
		expect(created).toEqual([]);
	});

	test("one that is there is left as it is", async () => {
		const { audited } = await run(`${HOME}/Pictures`);
		expect(audited).toEqual([`catalog.folder ${HOME}/Pictures`]);
	});

	test("a dot folder is refused before anything is made", async () => {
		await expect(run(`${HOME}/Pictures/.thumbs/x`)).rejects.toMatchObject({
			code: "INVALID",
		});
	});

	test("a link on the way, or no file helper, fails the install with nothing made", async () => {
		await expect(run(`${HOME}/Pictures/x/new`)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		await expect(run(`${HOME}/Pictures/Other`, null)).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
		expect(existsSync(inRoot("home/user/Pictures/Other"))).toBe(false);
		expect(existsSync(inRoot("etc/new"))).toBe(false);
	});
});

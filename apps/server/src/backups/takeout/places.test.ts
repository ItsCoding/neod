import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createHost, type DockerDriver, type RunOnceSpec } from "@neo/host";
import {
	EMPTY_STORAGE_LAYOUT,
	type JobView,
	type StorageLayout,
	type TakeoutLocation,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../../db/migrate.js";
import { type Db, openDb } from "../../db/open.js";
import { createLocalExecutor } from "../../files/executor.js";
import { FilesService } from "../../files/service.js";
import { JobService } from "../../jobs/service.js";
import { isFinal } from "../../jobs/store.js";
import { SecretStore } from "../../secrets/store.js";
import { HomeTargets } from "../../storage/home-targets.js";
import type { IcloudArchive } from "./jobs.js";
import type { TakeoutMover } from "./move.js";
import type { TakeoutService } from "./service.js";
import type { TakeoutStore } from "./store.js";
import { wireTakeout } from "./wiring.js";

// The import with its folders in the login user's home folder and on the Home share: where the worker runs as the login user, what
// the container sees, how a legacy row goes on, and the move of the copy (Move...).

const HOME = "/home/user";
const GiB = 2 ** 30;
const PART = "takeout-20261220T101500Z-001.zip";

let base: string;
let db: Db;
let jobs: JobService;
let takeout: TakeoutService;
let store: TakeoutStore;
let docker: DockerDriver;
let specs: RunOnceSpec[];
let layout: StorageLayout;
let homeDown: boolean;
let free: { total: number; free: number };
let icloudHome: string[];
let sameDisk: boolean;
/** The next rename (a `/space` container) ends with EXDEV, as a rename across two mounts of one file system does. */
let exdevOnRename: boolean;
let stopAfter: number | null;
let seen: { mode: number; group: number }[];
let icloudArchive: IcloudArchive | null;

const files = () => join(base, "files");
const home = (...parts: string[]) => join(files(), HOME, ...parts);
const nas = (...parts: string[]) => join(base, "mnt", "nas", ...parts);
const local = (...parts: string[]) => join(base, "local", ...parts);
const mover = () => takeout.move as TakeoutMover;

const homeSource: TakeoutLocation = {
	place: "home",
	share: null,
	folder: "Downloads/Takeout",
};
const homeCopy: TakeoutLocation = {
	place: "home",
	share: null,
	folder: "Pictures/Google Photos",
};
const nasCopy: TakeoutLocation = {
	place: "share",
	share: "nas",
	folder: "Pictures/Google Photos",
};
const legacySource: TakeoutLocation = { share: null, folder: "google" };
const legacyCopy: TakeoutLocation = { share: null, folder: "copy" };

function put(path: string, data: string) {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, data);
}

/** Every file below a folder, by relative path. */
function tree(root: string, sub = ""): Record<string, string> {
	const out: Record<string, string> = {};
	for (const entry of readdirSync(join(root, sub), { withFileTypes: true })) {
		const rel = join(sub, entry.name);
		if (entry.isDirectory()) Object.assign(out, tree(root, rel));
		else out[rel] = readFileSync(join(root, rel), "utf8");
	}
	return out;
}

beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-takeout-places-")));
	for (const dir of [
		"local",
		"jobs",
		"state",
		"journals",
		"files/home/user/Downloads/Takeout",
		"mnt/nas",
		"mnt/private",
	])
		mkdirSync(join(base, dir), { recursive: true });
	db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	docker = host.docker;
	jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: Date.now,
		mode: "in-process",
		host,
	});
	layout = EMPTY_STORAGE_LAYOUT;
	homeDown = false;
	free = { total: 1000 * GiB, free: 900 * GiB };
	icloudHome = [];
	sameDisk = true;
	exdevOnRename = false;
	stopAfter = null;
	seen = [];
	icloudArchive = null;
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({ root: files(), user: "tester" }),
	});
	const homeFiles = {
		home: async () => {
			// the file helper being away
			if (homeDown) throw new Error("the file helper is down");
			return {
				home: HOME,
				user: "tester",
				uid: 1000,
				gid: 1001,
				maxUploadBytes: 1,
				places: [],
			};
		},
		stat: service.stat.bind(service),
		create: service.create.bind(service),
		list: service.list.bind(service),
		statfs: async (path: string) => ({
			...(await service.statfs(path)),
			totalBytes: free.total,
			freeBytes: free.free,
		}),
		count: service.count.bind(service),
	};
	const wired = wireTakeout({
		db,
		secrets: new SecretStore(db, randomBytes(32), Date.now),
		clock: Date.now,
		jobs,
		docker,
		storage: {
			list: async () => [
				{ spec: { name: "nas" }, foreign: false },
				{ spec: { name: "private" }, foreign: false },
			],
			ensureMounted: async () => undefined,
		} as never,
		repositoryDir: async () => null,
		home: { targets: new HomeTargets({ files: homeFiles }), files: homeFiles },
		layout: () => layout,
		zone: () => "UTC",
		moveRoot: join(base, "journals"),
		// one file system per place, unless the test says everything is one disk
		moveDeps: (real) => ({
			...real,
			space: async (end) => {
				const there = await real.space(end);
				return sameDisk
					? there
					: { ...there, dev: end.kind === "home" ? "home" : String(end.share) };
			},
		}),
		icloud: {
			archive: () => icloudArchive,
			copy: () => ({ running: false, lastRunAt: null }),
			folders: () => [],
			homeFolders: () => icloudHome,
		},
		mock: {
			localRoot: local(),
			homeRoot: files(),
			sharesRoot: join(base, "mnt"),
			stateDir: join(base, "state"),
			mountinfo: async () =>
				`36 35 0:30 / ${join(base, "mnt", "nas")} rw - nfs4 server:/export rw\n37 35 0:31 / ${join(base, "mnt", "private")} rw - nfs4 server:/export2 rw\n`,
			statfs: async () => ({
				blocks: (1000 * GiB) / 4096,
				bsize: 4096,
				bavail: (900 * GiB) / 4096,
			}),
			systemPaths: [base],
		},
	});
	takeout = wired.service;
	store = wired.store;
	specs = [];
	const play = docker.runOnce.bind(docker);
	docker.runOnce = async (spec) => {
		specs.push(spec);
		const job = spec.mounts.find((m) => m.target === "/job")?.source;
		if (job && spec.labels["dev.neo.takeout"] === "1") {
			const info = statSync(job);
			seen.push({ mode: info.mode & 0o7777, group: info.gid });
		}
		if (exdevOnRename && spec.mounts.some((m) => m.target === "/space")) {
			exdevOnRename = false;
			spec.onLine(
				JSON.stringify({
					event: "error",
					code: "cross_device",
					detail: "mock",
				}),
			);
			return { code: 1 };
		}
		// a test that stops a move after some files: it says how many, and the job is cancelled when they are copied
		if (stopAfter !== null && spec.mounts.some((m) => m.target === "/from")) {
			const line = spec.onLine;
			let copied = 0;
			spec.onLine = (text) => {
				line(text);
				if (text.includes('"event":"progress"')) copied += 1;
				if (copied === stopAfter) {
					stopAfter = null;
					const id = jobs.activeParams("takeout.move")[0]?.id;
					if (id) void jobs.cancel(id);
				}
			};
		}
		return play(spec);
	};
});

afterEach(async () => {
	await jobs.stop();
	rmSync(base, { recursive: true, force: true });
});

const ended = (id: string) =>
	new Promise<JobView>((resolve) => {
		const off = jobs.watch(id, (view) => {
			if (!isFinal(view.state)) return;
			queueMicrotask(() => off());
			resolve(view);
		});
	});

async function until(check: () => boolean) {
	for (let i = 0; i < 400 && !check(); i += 1)
		await new Promise((r) => setTimeout(r, 5));
	expect(check()).toBe(true);
}

const finished = async (start: Promise<{ jobId: string }>) =>
	ended((await start).jobId);

/** The workers of the import (not the mover's). */
const workers = () =>
	specs.filter((s) => s.mounts.some((m) => m.target === "/state"));

async function setUp(
	source: TakeoutLocation,
	archive: TakeoutLocation,
	parts = [PART],
) {
	await takeout.createFolder(source);
	await takeout.createFolder(archive);
	const root = (loc: TakeoutLocation) =>
		loc.place === "home"
			? home(loc.folder)
			: loc.share === null
				? local(loc.folder)
				: join(base, "mnt", loc.share, loc.folder);
	for (const name of parts) put(join(root(source), name), "zip");
	await takeout.setFolders({ source, archive });
}

describe("a copy in the home folder", () => {
	it("stores home folders, mounts only them, and runs the worker as the login user", async () => {
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "nas" };
		await setUp(homeSource, homeCopy);
		const view = await takeout.view();
		expect(view.settings).toMatchObject({
			source: homeSource,
			archive: homeCopy,
		});
		expect(view.archivePath).toBe(join(HOME, "Pictures/Google Photos"));
		const done = await finished(takeout.import());
		expect(done.state).toBe("succeeded");
		const run = workers().at(-1) as RunOnceSpec;
		// the login user's ids from the file helper, the group neo-stacks (the mock host's own group), never root
		expect(run.user).toBe("1000:1001");
		expect(run.groupAdd).toEqual([String(process.getgid?.())]);
		const mounts = Object.fromEntries(
			run.mounts.map((m) => [m.target, m.source]),
		);
		expect(mounts["/source"]).toBe(home("Downloads/Takeout"));
		expect(mounts["/archive"]).toBe(home("Pictures/Google Photos"));
		// the Takeout is mounted read-only, and nothing but the folders chosen and neod's own state is mounted
		expect(run.mounts.find((m) => m.target === "/source")?.readOnly).toBe(true);
		expect(run.mounts.map((m) => m.target).sort()).toEqual([
			"/archive",
			"/job",
			"/source",
			"/state",
		]);
		expect(existsSync(home("Pictures/Google Photos", ".neo-takeout"))).toBe(
			true,
		);
		// the worker is told to keep neod's state shareable with neo
		expect(store.state().settings?.archiveId).toMatch(/^[0-9a-f]{20}$/);
	});

	it("shares the work folder with the group and nothing wider", async () => {
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "nas" };
		await setUp(homeSource, homeCopy);
		await finished(takeout.import());
		const top = seen.at(-1);
		expect(top?.mode).toBe(0o2770);
		expect(top?.group).toBe(process.getgid?.());
	});

	it("takes the survey, the report and the repair's jobs as the same user", async () => {
		await setUp(homeSource, homeCopy);
		expect((await finished(takeout.survey())).state).toBe("succeeded");
		expect((await finished(takeout.import())).state).toBe("succeeded");
		expect((await finished(takeout.audit())).state).toBe("succeeded");
		for (const run of workers()) expect(run.user).toBe("1000:1001");
		expect(workers().length).toBeGreaterThanOrEqual(3);
	});

	it("does not ask the file helper for a copy that is not the login user's", async () => {
		homeDown = true;
		await setUp(legacySource, legacyCopy);
		expect((await finished(takeout.import())).state).toBe("succeeded");
		const run = workers().at(-1) as RunOnceSpec;
		expect(run.user).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
		expect(run.groupAdd ?? []).toEqual([]);
	});

	it("does not start when the login user's ids are not known", async () => {
		await setUp(homeSource, homeCopy);
		homeDown = true;
		await expect(takeout.import()).rejects.toThrow();
		expect(workers()).toHaveLength(0);
	});

	it("refuses a Takeout in the home folder with a copy that neo writes", async () => {
		await takeout.createFolder(homeSource);
		await takeout.createFolder(legacyCopy);
		await expect(
			takeout.setFolders({ source: homeSource, archive: legacyCopy }),
		).rejects.toThrow(/home folder or on the Home share/);
		await takeout.createFolder({
			place: "share",
			share: "private",
			folder: "g",
		});
		await expect(
			takeout.setFolders({
				source: homeSource,
				archive: { place: "share", share: "private", folder: "g" },
			}),
		).rejects.toThrow(/Home share/);
	});

	it("refuses a link in the way, a dot folder and the home folder itself", async () => {
		mkdirSync(join(base, "elsewhere"));
		symlinkSync(join(base, "elsewhere"), home("Linked"));
		await expect(
			takeout.createFolder({
				place: "home",
				share: null,
				folder: "Linked/inner",
			}),
		).rejects.toThrow();
		expect(existsSync(join(base, "elsewhere", "inner"))).toBe(false);
		await expect(
			takeout.createFolder({ place: "home", share: null, folder: ".ssh" }),
		).rejects.toThrow();
		await takeout.createFolder(homeCopy);
		await expect(
			takeout.setFolders({
				source: { place: "home", share: null, folder: "Linked" },
				archive: homeCopy,
			}),
		).rejects.toThrow();
	});

	it("refuses folders in or around an iCloud folder in the home folder, both ways", async () => {
		icloudHome = ["Pictures/iCloud", "iCloud Drive"];
		await takeout.createFolder(homeSource);
		await takeout.createFolder({
			place: "home",
			share: null,
			folder: "Pictures/iCloud/google",
		});
		await expect(
			takeout.setFolders({
				source: homeSource,
				archive: {
					place: "home",
					share: null,
					folder: "Pictures/iCloud/google",
				},
			}),
		).rejects.toThrow(/must not be inside/);
		await takeout.createFolder({
			place: "home",
			share: null,
			folder: "Pictures",
		});
		await expect(
			takeout.setFolders({
				source: homeSource,
				archive: { place: "home", share: null, folder: "Pictures" },
			}),
		).rejects.toThrow(/must not be inside/);
		await takeout.createFolder(homeCopy);
		await takeout.setFolders({ source: homeSource, archive: homeCopy });
	});

	it("does not start the import when the copy's disk is nearly full", async () => {
		await setUp(homeSource, homeCopy);
		free = { total: 1000 * GiB, free: GiB / 100 };
		await expect(takeout.import()).rejects.toThrow(/not enough free space/);
		expect(workers()).toHaveLength(0);
	});

	it("lists the folders of the home folder, plain names only", async () => {
		mkdirSync(home("Documents"));
		mkdirSync(home(".config"));
		writeFileSync(home("notes.txt"), "x");
		const list = await takeout.folders({
			place: "home",
			share: null,
			folder: "",
		});
		expect(list.path).toBe(HOME);
		expect(list.folders).toEqual(["Documents", "Downloads"]);
	});

	it("makes the suggestions: the Takeout in Downloads, the copy next to the iCloud photos", async () => {
		expect(takeout.suggestions()).toEqual({
			source: homeSource,
			archive: homeCopy,
		});
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "nas" };
		expect(takeout.suggestions().archive).toEqual(nasCopy);
	});
});

describe("a copy on a share", () => {
	it("is the login user's on the Home share and neo's on another share", async () => {
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "nas" };
		await setUp(homeSource, nasCopy);
		await finished(takeout.import());
		expect(workers().at(-1)?.user).toBe("1000:1001");
		// the unit may write the share's mount (the copy), and nothing is said about the home folder
		const params = jobs.list({ kind: "takeout.import" })[0];
		expect(params).toBeDefined();

		specs = [];
		await takeout.createFolder({
			place: "share",
			share: "private",
			folder: "g",
		});
		await takeout.createFolder(legacySource);
		put(local("google", PART), "zip");
		await takeout.setFolders({
			source: legacySource,
			archive: { place: "share", share: "private", folder: "g" },
		});
		await finished(takeout.import());
		expect(workers().at(-1)?.user).toBe(
			`${process.getuid?.()}:${process.getgid?.()}`,
		);
		expect(workers().at(-1)?.groupAdd ?? []).toEqual([]);
	});

	it("refuses a share folder with a home folder for a place and the other way round", async () => {
		await expect(
			takeout.createFolder({
				place: "home",
				share: "nas",
				folder: "x",
			} as never),
		).rejects.toThrow();
		await expect(
			takeout.createFolder({
				place: "share",
				share: null,
				folder: "x",
			} as never),
		).rejects.toThrow();
	});
});

describe("a row stored before the storage order", () => {
	it("reads as /srv/takeout (here: the mock host's folder) and goes on as before, as neo", async () => {
		await setUp(legacySource, legacyCopy);
		// the row as it was stored: no place
		const stored = store.state().settings;
		expect(stored?.source).toEqual(legacySource);
		expect(stored?.archive).toEqual(legacyCopy);
		expect((await takeout.view()).archivePath).toBe(local("copy"));
		expect((await finished(takeout.survey())).state).toBe("succeeded");
		expect((await finished(takeout.import())).state).toBe("succeeded");
		const run = workers().at(-1) as RunOnceSpec;
		expect(run.user).toBe(`${process.getuid?.()}:${process.getgid?.()}`);
		expect(run.mounts.find((m) => m.target === "/archive")?.source).toBe(
			local("copy"),
		);
		// nothing was rewritten with a place
		expect(store.state().settings?.archive).toEqual(legacyCopy);
	});

	it("a row of a share without a place still reads as a share", async () => {
		await takeout.createFolder({ share: "private", folder: "g" });
		await takeout.createFolder(legacySource);
		put(local("google", PART), "zip");
		await takeout.setFolders({
			source: legacySource,
			archive: { share: "private", folder: "g" },
		});
		expect((await finished(takeout.import())).state).toBe("succeeded");
		expect(existsSync(join(base, "mnt", "private", "g", ".neo-takeout"))).toBe(
			true,
		);
	});
});

const imported = async (source = legacySource, archive = legacyCopy) => {
	await setUp(source, archive);
	await finished(takeout.import());
	const root =
		archive.place === "home" ? home(archive.folder) : local(archive.folder);
	put(join(root, "Library", "2026", "IMG_1.jpg"), "photo one");
	put(join(root, "Library", "2026", "IMG_2.jpg"), "photo two");
	return root;
};
const start = (archive: TakeoutLocation) =>
	finished(mover().start({ archive }));

describe("Move... for the copy", () => {
	it("copies the copy to the home folder as the login user, switches the folder and keeps the old one", async () => {
		sameDisk = false;
		const old = await imported();
		const id = store.state().settings?.archiveId;
		expect(id).toMatch(/^[0-9a-f]{20}$/);
		const view = await start(homeCopy);
		expect(view.state).toBe("succeeded");
		const run = specs.filter((s) =>
			s.mounts.some((m) => m.target === "/to"),
		)[0];
		expect(run?.user).toBe("1000:1001");
		expect(run?.network).toBe("none");
		expect(run?.mounts.find((m) => m.target === "/from")?.readOnly).toBe(true);
		const now = tree(home("Pictures/Google Photos"));
		expect(now["Library/2026/IMG_1.jpg"]).toBe("photo one");
		expect(now[".neo-takeout"]).toContain(String(id));
		// the stored folder and the id of the copy: the index belongs to the copy, so it stays
		const settings = store.state().settings;
		expect(settings?.archive).toEqual(homeCopy);
		expect(settings?.archiveId).toBe(id);
		// the old folder is kept beside itself under its new name, and nothing is deleted
		expect(existsSync(old)).toBe(false);
		const kept = readdirSync(local()).filter((n) => n.startsWith("_old-"));
		expect(kept).toHaveLength(1);
		expect(
			readFileSync(local(kept[0] as string, "Library/2026/IMG_2.jpg"), "utf8"),
		).toBe("photo two");
		expect(mover().state().undo?.kept).toBe(local(kept[0] as string));
		// the next run uses the new folder, as the login user
		specs = [];
		expect((await finished(takeout.audit())).state).toBe("succeeded");
		expect(
			workers()
				.at(-1)
				?.mounts.find((m) => m.target === "/archive")?.source,
		).toBe(home("Pictures/Google Photos"));
		expect(workers().at(-1)?.user).toBe("1000:1001");
	});

	it("goes on where it was after a stop: nothing is switched meanwhile, no file is copied twice", async () => {
		sameDisk = false;
		const old = await imported();
		for (let n = 0; n < 8; n += 1)
			put(join(old, "Library", `f${n}.jpg`), `data ${n}`);
		stopAfter = 3;
		const first = await mover().start({ archive: homeCopy });
		expect((await ended(first.jobId)).state).toBe("cancelled");
		expect(store.state().settings?.archive).toEqual(legacyCopy);
		expect(existsSync(join(old, "Library", "f0.jpg"))).toBe(true);
		await until(() => mover().state().error !== null);
		expect(mover().state().error).toMatch(/stopped/);
		const preview = await mover().preview({ archive: homeCopy });
		expect(preview.resume).toBe(true);
		expect(preview.notes.join(" ")).toMatch(/stopped before/);
		expect(preview.notes.join(" ")).toMatch(/links to the files in Library/);
		const again = await start(homeCopy);
		expect(again.state).toBe("succeeded");
		expect(tree(home("Pictures/Google Photos"))["Library/f7.jpg"]).toBe(
			"data 7",
		);
		expect(store.state().settings?.archive).toEqual(homeCopy);
		// the journal of a move that is done is gone
		expect(
			readdirSync(join(base, "journals")).filter(
				(n) => !n.startsWith("aside-"),
			),
		).toEqual([]);
	});

	it("is one rename inside one share, and has no old folder to keep", async () => {
		await takeout.createFolder(legacySource);
		put(local("google", PART), "zip");
		await takeout.createFolder({
			place: "share",
			share: "nas",
			folder: "G/one",
		});
		await takeout.setFolders({
			source: legacySource,
			archive: { place: "share", share: "nas", folder: "G/one" },
		});
		await finished(takeout.import());
		const preview = await mover().preview({
			archive: { place: "share", share: "nas", folder: "G/two" },
		});
		expect(preview.sameFs).toBe(true);
		const view = await start({ place: "share", share: "nas", folder: "G/two" });
		expect(view.state).toBe("succeeded");
		expect(existsSync(nas("G", "two", ".neo-takeout"))).toBe(true);
		expect(existsSync(nas("G", "one"))).toBe(false);
		expect(store.state().settings?.archive).toEqual({
			place: "share",
			share: "nas",
			folder: "G/two",
		});
	});

	it("is a copy between two shares, also when both show one file system id", async () => {
		await takeout.createFolder(legacySource);
		put(local("google", PART), "zip");
		await takeout.createFolder({
			place: "share",
			share: "nas",
			folder: "G/one",
		});
		await takeout.setFolders({
			source: legacySource,
			archive: { place: "share", share: "nas", folder: "G/one" },
		});
		await finished(takeout.import());
		const to = { place: "share", share: "private", folder: "G/one" } as const;
		expect((await mover().preview({ archive: to })).sameFs).toBe(false);
		specs = [];
		expect((await start(to)).state).toBe("succeeded");
		expect(specs.some((s) => s.mounts.some((m) => m.target === "/space"))).toBe(
			false,
		);
		expect(
			existsSync(join(base, "mnt", "private", "G", "one", ".neo-takeout")),
		).toBe(true);
	});

	it("falls back to a copy when a planned rename ends with EXDEV", async () => {
		await takeout.createFolder(legacySource);
		put(local("google", PART), "zip");
		await takeout.createFolder({
			place: "share",
			share: "nas",
			folder: "G/one",
		});
		await takeout.setFolders({
			source: legacySource,
			archive: { place: "share", share: "nas", folder: "G/one" },
		});
		await finished(takeout.import());
		specs = [];
		exdevOnRename = true;
		const view = await start({ place: "share", share: "nas", folder: "G/two" });
		expect(view.state).toBe("succeeded");
		expect(
			specs.filter((s) => s.mounts.some((m) => m.target === "/space")),
		).toHaveLength(1);
		expect(existsSync(nas("G", "two", ".neo-takeout"))).toBe(true);
		// copied, so the old folder is kept beside itself
		expect(readdirSync(nas("G")).some((n) => n.startsWith("_old-"))).toBe(true);
		expect(store.state().settings?.archive).toEqual({
			place: "share",
			share: "nas",
			folder: "G/two",
		});
		expect(mover().state().undo).not.toBeNull();
	});

	it("undoes the move: the old folder gets its name back, the stored folder too, the new copy stays", async () => {
		sameDisk = false;
		const old = await imported();
		await start(homeCopy);
		await mover().undo();
		expect(existsSync(old)).toBe(true);
		expect(readdirSync(local()).filter((n) => n.startsWith("_old-"))).toEqual(
			[],
		);
		expect(store.state().settings?.archive).toEqual(legacyCopy);
		expect(existsSync(home("Pictures/Google Photos", ".neo-takeout"))).toBe(
			true,
		);
		expect(mover().state().undo).toBeNull();
		await expect(mover().undo()).rejects.toThrow(/nothing neod can undo/);
	});

	it("refuses to undo when photos were imported into the new folder since", async () => {
		sameDisk = false;
		await imported();
		await start(homeCopy);
		await new Promise((r) => setTimeout(r, 5));
		expect((await finished(takeout.import())).state).toBe("succeeded");
		await expect(mover().undo()).rejects.toThrow(
			/imported into the new folder/,
		);
	});

	it("refuses a new folder that is not empty", async () => {
		sameDisk = false;
		await imported();
		put(home("Pictures/Google Photos/holiday.jpg"), "x");
		await expect(mover().start({ archive: homeCopy })).rejects.toThrow(
			/not empty/,
		);
		expect(store.state().settings?.archive).toEqual(legacyCopy);
	});

	it("refuses a new folder inside the Takeout folder, or around it", async () => {
		await setUp(homeSource, homeCopy);
		await expect(
			mover().preview({
				archive: {
					place: "home",
					share: null,
					folder: "Downloads/Takeout/copy",
				},
			}),
		).rejects.toThrow(/inside the Takeout folder/);
		await expect(
			mover().preview({
				archive: { place: "home", share: null, folder: "Downloads" },
			}),
		).rejects.toThrow(/inside the Takeout folder/);
	});

	it("does not start while a Google Photos job runs, and keeps the others out while it moves", async () => {
		sameDisk = false;
		await imported();
		const running = takeout.survey();
		await running;
		await expect(mover().start({ archive: homeCopy })).rejects.toThrow(
			/Google Photos job/,
		);
		await ended((await running).jobId);
		const moving = await mover().start({ archive: homeCopy });
		await expect(takeout.import()).rejects.toThrow(/busy/);
		await expect(
			takeout.setFolders({ source: legacySource, archive: legacyCopy }),
		).rejects.toThrow(/being moved/);
		await ended(moving.jobId);
		expect(store.state().settings?.archive).toEqual(homeCopy);
	});

	it("refuses the legacy folder and a Takeout in the home folder with a copy that is neo's", async () => {
		await imported();
		await expect(
			mover().preview({ archive: { share: null, folder: "other" } }),
		).rejects.toThrow();
		await setUp(homeSource, homeCopy);
		await takeout.createFolder({
			place: "share",
			share: "private",
			folder: "p",
		});
		await expect(
			mover().preview({
				archive: { place: "share", share: "private", folder: "p" },
			}),
		).rejects.toThrow(/Home share/);
	});
});

describe("who writes what when the copy and the iCloud archive differ", () => {
	const legacyIcloud = () => {
		mkdirSync(local("icloud"), { recursive: true });
		icloudArchive = { path: local("icloud"), digest: "d".repeat(20) };
	};
	const NEO = () => `${process.getuid?.()}:${process.getgid?.()}`;
	const indexFolder = () => join(base, "state", "index");

	it("refuses a repair of a login copy before any change while the iCloud archive is neod's", async () => {
		legacyIcloud();
		await setUp(homeSource, homeCopy);
		expect((await finished(takeout.import())).state).toBe("succeeded");
		const started = workers().length;
		const refusal = /iCloud archive is still in one folder/;
		await expect(
			takeout.apply({
				planId: "f".repeat(20),
				digest: "e".repeat(64),
				first20: true,
			}),
		).rejects.toThrow(refusal);
		await expect(
			takeout.undo({ applyId: "f".repeat(20) } as never),
		).rejects.toThrow(refusal);
		expect(workers()).toHaveLength(started);
		expect(jobs.activeParams("takeout.apply")).toEqual([]);
	});

	it("still reads the iCloud archive for a login copy: the report and the preview only look", async () => {
		legacyIcloud();
		await setUp(homeSource, homeCopy);
		await finished(takeout.import());
		expect((await finished(takeout.audit())).state).toBe("succeeded");
		expect((await finished(takeout.plan({} as never))).state).toBe("succeeded");
		const run = workers().at(-1) as RunOnceSpec;
		expect(run.user).toBe("1000:1001");
		expect(run.mounts.find((m) => m.target === "/icloud")?.readOnly).toBe(true);
	});

	it("repairs a neo copy as neo, with the iCloud archive writable", async () => {
		legacyIcloud();
		await setUp(legacySource, legacyCopy);
		await finished(takeout.import());
		expect((await finished(takeout.plan({} as never))).state).toBe("succeeded");
		const plan = (await takeout.view()).plan;
		if (!plan) throw new Error("no preview");
		const done = await finished(
			takeout.apply({ planId: plan.id, digest: plan.digest, first20: true }),
		);
		expect(done.state).toBe("succeeded");
		const run = workers().at(-1) as RunOnceSpec;
		expect(run.user).toBe(NEO());
		expect(run.mounts.find((m) => m.target === "/icloud")?.readOnly).toBe(
			false,
		);
	});

	it("keeps the index writable for neo after Move... to the login user and Undo", async () => {
		sameDisk = false;
		await imported();
		// neo's own index folder: nothing is shared yet
		expect(statSync(indexFolder()).mode & 0o7777).toBe(0o700);
		expect(workers().at(-1)?.groupAdd ?? []).toEqual([]);
		expect((await start(homeCopy)).state).toBe("succeeded");
		expect((await finished(takeout.audit())).state).toBe("succeeded");
		// the login user's run shares the folder with the group
		expect(workers().at(-1)?.user).toBe("1000:1001");
		expect(statSync(indexFolder()).mode & 0o7777).toBe(0o2770);
		await mover().undo();
		specs = [];
		expect((await finished(takeout.audit())).state).toBe("succeeded");
		// neo again: same folder, so neo joins the group that the login user's files have
		const run = workers().at(-1) as RunOnceSpec;
		expect(run.user).toBe(NEO());
		expect(run.groupAdd).toEqual([String(statSync(indexFolder()).gid)]);
		expect(run.groupAdd?.[0]).not.toBe("0");
		expect(statSync(indexFolder()).mode & 0o7777).toBe(0o2770);
		expect(run.mounts.find((m) => m.target === "/archive")?.source).toBe(
			local("copy"),
		);
	});

	it("leaves a neo index private as long as the login user never ran", async () => {
		await setUp(legacySource, legacyCopy);
		await finished(takeout.import());
		await finished(takeout.audit());
		for (const run of workers()) {
			expect(run.user).toBe(NEO());
			expect(run.groupAdd ?? []).toEqual([]);
		}
		expect(statSync(indexFolder()).mode & 0o7777).toBe(0o700);
	});
});

describe("Undo of the move and what was written since", () => {
	const toShare: TakeoutLocation = {
		place: "share",
		share: "private",
		folder: "g",
	};

	it("refuses after a repair was applied in the new folder, and keeps everything as it is", async () => {
		mkdirSync(local("icloud"), { recursive: true });
		icloudArchive = { path: local("icloud"), digest: "d".repeat(20) };
		await imported();
		await takeout.createFolder(toShare);
		expect((await finished(mover().start({ archive: toShare }))).state).toBe(
			"succeeded",
		);
		await new Promise((r) => setTimeout(r, 5));
		expect((await finished(takeout.plan({} as never))).state).toBe("succeeded");
		const plan = (await takeout.view()).plan;
		if (!plan) throw new Error("no preview");
		expect(
			(
				await finished(
					takeout.apply({
						planId: plan.id,
						digest: plan.digest,
						first20: true,
					}),
				)
			).state,
		).toBe("succeeded");
		await expect(mover().undo()).rejects.toThrow(/worked in the new folder/);
		expect(store.state().settings?.archive).toEqual(toShare);
		expect(mover().state().undo).not.toBeNull();
	});

	it("refuses when the stored copy is not the moved one any more", async () => {
		await imported();
		await takeout.createFolder(toShare);
		expect((await finished(mover().start({ archive: toShare }))).state).toBe(
			"succeeded",
		);
		const other: TakeoutLocation = {
			place: "share",
			share: "private",
			folder: "h",
		};
		await takeout.createFolder(other);
		await takeout.setFolders({ source: legacySource, archive: other });
		await expect(mover().undo()).rejects.toThrow(/changed since/);
		expect(store.state().settings?.archive).toEqual(other);
	});
});

import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerRecord, createHost, type RunOnceSpec } from "@neo/host";
import {
	EMPTY_STORAGE_LAYOUT,
	ICLOUD_ITEM_ID,
	type ICloudMoveStartInput,
	type JobView,
	type StorageLayout,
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
import { readOld } from "../../storage/move-folder.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import type { StackLook } from "./immich-stack.js";
import type { StackOps } from "./move.js";
import { accountDigest } from "./paths.js";
import type { ICloudService } from "./service.js";
import { wireICloud } from "./wiring.js";

// "Move..." of the iCloud folders through the server, with the mock host playing the container over real folders: the preview, the
// copy and its check, the one rename, the cut of a legacy archive, the stack of Immich, the NAS panel, the refusals, the undo.

const HOME = "/home/user";
const GiB = 2 ** 30;
const OLD_NAME = /^_old-\d{8}-/;

let base: string;
let db: Db;
let jobs: JobService;
let items: ItemsService;
let icloud: ICloudService;
let specs: RunOnceSpec[];
let layout: StorageLayout;
let stack: FakeStack;
let containers: ContainerRecord[];
let sameDisk: boolean;
let stopAfter: number | null;
let breakAside: boolean;
let mounts: { spec: Record<string, unknown>; foreign: boolean }[];
const files = () => join(base, "files");
const home = (...parts: string[]) => join(files(), HOME, ...parts);
const nas = (...parts: string[]) => join(base, "mnt", "nas", ...parts);
const private_ = (...parts: string[]) => join(base, "mnt", "private", ...parts);

const content = {
	photos: true,
	sharedLibrary: false,
	hidden: false,
	sharedAlbums: false,
	edited: false,
	drive: true,
	driveFolders: [],
};
const drive = { place: "home", share: null, folder: "iCloud Drive" } as const;
const photos = {
	place: "share",
	share: "nas",
	folder: "Pictures/iCloud",
} as const;
const account = {
	email: "me@example.com",
	password: "apple-secret-pw",
	content,
	immich: null,
};
const IMMICH = {
	container: "immich_server",
	port: 2283,
	library: "",
	key: "k",
} as const;

const mount = (name: string, server = "192.168.1.5") => ({
	spec: {
		name,
		server,
		export: `/volume1/${name}`,
		version: "3",
		readOnly: false,
	},
	purposes: [],
	status: {},
	foreign: false,
});

class FakeStack implements StackOps {
	kind: StackLook["kind"] = "inline";
	text = "";
	rev = 3;
	calls: string[] = [];
	failDeploy = false;
	private revisions = new Map<number, string>();

	constructor(private readonly onDeployed: (text: string) => void) {}

	async look(name: string) {
		return {
			name,
			kind: this.kind,
			deployedRev: this.rev,
			text: this.kind === "inline" ? this.text : null,
			sha256: this.kind === "inline" ? `sha-${this.text.length}` : null,
		};
	}
	async save(_name: string, text: string, base: string) {
		this.calls.push("save");
		if (base !== `sha-${this.text.length}`) throw new Error("the file changed");
		this.revisions.set(this.rev, this.text);
		this.text = text;
	}
	async deploy(_name: string) {
		this.calls.push("deploy");
		if (this.failDeploy) return { jobId: await failedJob() };
		this.rev += 1;
		this.onDeployed(this.text);
		return { jobId: await succeededJob() };
	}
	async rollback(_name: string, rev: number) {
		this.calls.push(`rollback ${rev}`);
		this.text = this.revisions.get(rev) ?? this.text;
		this.onDeployed(this.text);
		return { jobId: await succeededJob() };
	}
}

/** A job that has ended, as the stacks service's deploy answers with. */
const doneJobs = new Map<string, JobView>();
async function succeededJob(): Promise<string> {
	return fakeJob("succeeded");
}
async function failedJob(): Promise<string> {
	return fakeJob("failed");
}
let jobSeq = 0;
function fakeJob(state: "succeeded" | "failed"): string {
	jobSeq += 1;
	const id = `fake${jobSeq}`;
	doneJobs.set(id, {
		id,
		state,
		message: state === "failed" ? "the deploy was refused" : "",
	} as unknown as JobView);
	return id;
}

const immichContainer = (source: string): ContainerRecord =>
	({
		id: "c1",
		name: "immich_server",
		image: "ghcr.io/immich-app/immich-server:release",
		project: "immich",
		service: "immich-server",
		state: "running",
		mounts: [{ type: "bind", source, target: "/external/icloud" }],
		networks: [{ name: "immich_default", ip: "172.20.0.2" }],
		labels: {},
	}) as unknown as ContainerRecord;

const composeWith = (source: string) =>
	`services:\n  immich-server:\n    image: ghcr.io/immich-app/immich-server:release\n    volumes:\n      - "${source}:/external/icloud:ro"\n`;

async function setup() {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-icloud-move-")));
	for (const dir of [
		"local",
		"jobs",
		"journals",
		"files/home/user",
		"mnt/nas/Pictures/iCloud",
		"mnt/private",
	])
		mkdirSync(join(base, dir), { recursive: true });
	db = openDb(":memory:");
	runMigrations(db);
	const host = createHost({ NEO_HOST: "mock" });
	jobs = new JobService({
		db,
		root: join(base, "jobs"),
		clock: Date.now,
		mode: "in-process",
		host,
	});
	const secrets = new SecretStore(db, randomBytes(32), Date.now);
	items = wireBackupItems({
		db,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		restoredRoot: join(base, "restored"),
	});
	layout = EMPTY_STORAGE_LAYOUT;
	sameDisk = true;
	stopAfter = null;
	breakAside = false;
	mounts = [mount("nas"), mount("private")];
	containers = [immichContainer(nas("Pictures", "iCloud"))];
	stack = new FakeStack((text) => {
		const found = /"([^"]+):\/external\/icloud:ro"/.exec(text);
		if (found) containers = [immichContainer(found[1] as string)];
	});
	stack.text = composeWith(nas("Pictures", "iCloud"));
	host.docker.containers = async () => containers;
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({
			root: join(base, "files"),
			user: "tester",
		}),
	});
	const homeFiles = {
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
		list: service.list.bind(service),
		statfs: async (path: string) => ({
			...(await service.statfs(path)),
			totalBytes: 1000 * GiB,
			freeBytes: 900 * GiB,
		}),
		count: service.count.bind(service),
	};
	icloud = wireICloud({
		db,
		secrets,
		clock: Date.now,
		zone: () => "UTC",
		jobs,
		items,
		docker: host.docker,
		repositoryDir: async () => null,
		storage: {
			list: async () => mounts,
			ensureMounted: async () => undefined,
		} as never,
		home: { targets: new HomeTargets({ files: homeFiles }), files: homeFiles },
		layout: () => layout,
		stacks: stack,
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
		takeoutFolders: () => [],
		mock: {
			localRoot: join(base, "local"),
			homeRoot: join(base, "files"),
			sharesRoot: join(base, "mnt"),
			mountinfo: async () =>
				`36 35 0:30 / ${join(base, "mnt", "nas")} rw - nfs4 server:/export rw\n37 35 0:31 / ${join(base, "mnt", "private")} rw - nfs4 server:/export2 rw\n`,
			statfs: async () => ({
				blocks: (1000 * GiB) / 4096,
				bsize: 4096,
				bavail: (900 * GiB) / 4096,
			}),
			systemPaths: [base],
		},
		retryMs: [1, 1],
	});
	specs = [];
	const inner = host.docker.runOnce;
	host.docker.runOnce = async (spec) => {
		specs.push(spec);
		// the container that renames the old folder cannot start
		if (breakAside && spec.mounts.some((m) => m.target === "/parent"))
			return { code: 125 };
		// a test that stops a move after some files: it says how many, and the job is cancelled when they are copied
		if (stopAfter !== null && spec.mounts.some((m) => m.target === "/from")) {
			const line = spec.onLine;
			let copied = 0;
			spec.onLine = (text) => {
				line(text);
				if (text.includes('"event":"progress"')) copied += 1;
				if (copied === stopAfter) {
					stopAfter = null;
					const id = jobs.activeParams("icloud.move")[0]?.id;
					if (id) void jobs.cancel(id);
				}
			};
		}
		return inner(spec);
	};
	// the stack's deploy job: the stacks service answers with one that has ended
	const get = jobs.get.bind(jobs);
	jobs.get = (id: string) => doneJobs.get(id) ?? get(id);
}

beforeEach(() => setup());
afterEach(async () => {
	items.stop();
	await jobs.stop();
	rmSync(base, { recursive: true, force: true });
});

async function settled(id: string): Promise<JobView> {
	for (let i = 0; i < 500; i += 1) {
		const view = jobs.get(id);
		if (view && isFinal(view.state)) return view;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("the job never ended");
}

async function until(read: () => boolean): Promise<void> {
	for (let i = 0; i < 500; i += 1) {
		if (read()) return;
		await new Promise((r) => setTimeout(r, 10));
	}
	throw new Error("it never happened");
}

const mover = () => icloud.move as NonNullable<ICloudService["move"]>;
const put = (path: string, data: string) => {
	mkdirSync(join(path, ".."), { recursive: true });
	writeFileSync(path, data);
};
const stored = () =>
	JSON.parse(
		(
			db.$client
				.prepare("select config from backup_item where id = ?")
				.get(ICLOUD_ITEM_ID) as { config: string }
		).config,
	);
const start = async (
	input: Partial<ICloudMoveStartInput> & Pick<ICloudMoveStartInput, "part">,
) =>
	settled(
		(await mover().start({ how: "neod", confirmStack: false, ...input })).jobId,
	);
const tree = (root: string): Record<string, string> => {
	const out: Record<string, string> = {};
	for (const name of readdirSync(root, { recursive: true }) as string[]) {
		try {
			out[name] = readFileSync(join(root, name), "utf8");
		} catch {
			// a folder
		}
	}
	return out;
};

describe("moving Drive out of the home folder", () => {
	const target = {
		place: "share",
		share: "nas",
		folder: "Moved/iCloud Drive",
	} as const;
	beforeEach(async () => {
		await icloud.connect({
			...account,
			content: { ...content, photos: false },
			drive,
		});
		put(home("iCloud Drive", "Documents", "note.txt"), "a note");
		put(home("iCloud Drive", ".neo", "files.json"), "{}");
		put(
			home("iCloud Drive", ".neo", "account"),
			JSON.stringify(accountDigest(account.email)),
		);
		sameDisk = false;
	});

	it("shows what would move before anything does, and changes nothing", async () => {
		const preview = await mover().preview({ part: "drive", drive: target });
		expect(preview.legs).toMatchObject([
			{
				part: "drive",
				from: `${HOME}/iCloud Drive`,
				to: join(base, "mnt", "nas", "Moved", "iCloud Drive"),
				sameFs: false,
				resume: false,
			},
		]);
		expect(preview.legs[0]?.files).toBeGreaterThanOrEqual(2);
		expect(preview.stack).toBeNull();
		expect(preview.suggestPanel).toBe(false);
		expect(existsSync(nas("Moved"))).toBe(false);
		expect(stored().drive).toEqual(drive);
		expect(specs).toHaveLength(0);
	});

	it("copies and checks, then switches the folder, then keeps the old one under a new name", async () => {
		const view = await start({ part: "drive", drive: target });
		expect(view.state).toBe("succeeded");
		expect(tree(nas("Moved", "iCloud Drive"))).toEqual({
			"Documents/note.txt": "a note",
			".neo/files.json": "{}",
			".neo/account": JSON.stringify(accountDigest(account.email)),
		});
		expect(stored().drive).toEqual(target);
		// the old folder is beside itself under its new name, with what it held
		const names = readdirSync(home());
		const old = names.find((n) => OLD_NAME.test(n));
		expect(old).toMatch(/-iCloud Drive$/);
		expect(
			readFileSync(home(old as string, "Documents", "note.txt"), "utf8"),
		).toBe("a note");
		expect(existsSync(home("iCloud Drive"))).toBe(false);
		expect(readOld(db).map((e) => e.path)).toEqual([`${HOME}/${old}`]);
		// the container is the login user (the folder is theirs) with the group that shares the journal folder, and has no network
		const copy = specs.find((s) => s.mounts.some((m) => m.target === "/from"));
		expect(copy).toMatchObject({ user: "1000:1001", network: "none" });
		expect(copy?.groupAdd).toHaveLength(1);
		expect(copy?.mounts.find((m) => m.target === "/from")).toMatchObject({
			readOnly: true,
		});
		expect(mover().state()).toMatchObject({
			jobId: null,
			error: null,
			undo: { canUndo: true },
		});
	});

	it("goes on where it was after a stop: nothing is switched meanwhile, no file is copied twice", async () => {
		for (let n = 0; n < 8; n += 1)
			put(home("iCloud Drive", `f${n}.txt`), `data ${n}`);
		stopAfter = 3;
		const first = await mover().start({
			part: "drive",
			drive: target,
			how: "neod",
			confirmStack: false,
		});
		expect((await settled(first.jobId)).state).toBe("cancelled");
		expect(stored().drive).toEqual(drive);
		expect(existsSync(home("iCloud Drive", "f0.txt"))).toBe(true);
		await until(() => mover().state().error !== null);
		expect(mover().state().error).toMatch(/stopped/);
		const preview = await mover().preview({ part: "drive", drive: target });
		expect(preview.legs[0]?.resume).toBe(true);
		expect(preview.notes.join(" ")).toMatch(/stopped before/);
		const again = await start({ part: "drive", drive: target });
		expect(again.state).toBe("succeeded");
		expect(tree(nas("Moved", "iCloud Drive"))["f7.txt"]).toBe("data 7");
		expect(stored().drive).toEqual(target);
		// the journal of a move that is done is gone
		expect(
			readdirSync(join(base, "journals")).filter(
				(n) => !n.startsWith("aside-"),
			),
		).toEqual([]);
	});

	it("is done when the old folder cannot be renamed: it is said, the old folder keeps its name, the undo is there", async () => {
		breakAside = true;
		const view = await start({ part: "drive", drive: target });
		expect(view.state).toBe("succeeded");
		expect(stored().drive).toEqual(target);
		expect(mover().state().error).toMatch(/could not be renamed/);
		expect(
			readFileSync(home("iCloud Drive", "Documents", "note.txt"), "utf8"),
		).toBe("a note");
		expect(readOld(db)).toEqual([]);
		expect(mover().state().undo).toMatchObject({ canUndo: true, kept: [] });
		await mover().undo();
		expect(stored().drive).toEqual(drive);
	});

	it("switches nothing when the new folder is not what the old one was", async () => {
		// a file the target should not have: the check fails after the copy
		mkdirSync(nas("Moved", "iCloud Drive"), { recursive: true });
		put(nas("Moved", "iCloud Drive", "mine.txt"), "mine");
		const preview = mover().preview({ part: "drive", drive: target });
		await expect(preview).rejects.toThrow(/not empty/);
		await expect(
			mover().start({
				part: "drive",
				drive: target,
				how: "neod",
				confirmStack: false,
			}),
		).rejects.toThrow(/not empty/);
		expect(stored().drive).toEqual(drive);
		expect(
			readFileSync(home("iCloud Drive", "Documents", "note.txt"), "utf8"),
		).toBe("a note");
		expect(tree(nas("Moved", "iCloud Drive"))).toEqual({ "mine.txt": "mine" });
	});

	it("refuses a share that is not there, folders inside each other, and a part the account does not have", async () => {
		await expect(
			mover().preview({
				part: "drive",
				drive: { place: "share", share: "gone", folder: "x" },
			}),
		).rejects.toThrow();
		await expect(
			mover().preview({
				part: "drive",
				drive: { place: "home", share: null, folder: "iCloud Drive/inside" },
			}),
		).rejects.toThrow(/in it/);
		await expect(
			mover().preview({ part: "photos", photos: photos }),
		).rejects.toThrow(/not saved/);
		await expect(
			mover().preview({ part: "split", drive: target }),
		).rejects.toThrow(/already/);
	});

	it("is undone by one step: the settings, the old folder's name; the new copy stays", async () => {
		await start({ part: "drive", drive: target });
		await mover().undo();
		expect(stored().drive).toEqual(drive);
		expect(
			readFileSync(home("iCloud Drive", "Documents", "note.txt"), "utf8"),
		).toBe("a note");
		expect(readdirSync(home()).some((n) => OLD_NAME.test(n))).toBe(false);
		expect(
			existsSync(nas("Moved", "iCloud Drive", "Documents", "note.txt")),
		).toBe(true);
		expect(readOld(db)).toEqual([]);
		expect(mover().state().undo).toBeNull();
		await expect(mover().undo()).rejects.toThrow(/nothing/);
	});

	it("is refused while iCloud copies, and a run waits while the folders move", async () => {
		const running = await icloud.test();
		await expect(
			mover().start({
				part: "drive",
				drive: target,
				how: "neod",
				confirmStack: false,
			}),
		).rejects.toThrow(/busy/);
		await jobs.cancel(running.jobId);
	});
});

describe("moving Photos on one file system", () => {
	beforeEach(async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
	});

	it("is one rename: no copy, no old folder, and the settings follow", async () => {
		const view = await start({
			part: "photos",
			photos: { place: "share", share: "nas", folder: "Pictures/Mine" },
		});
		expect(view.state).toBe("succeeded");
		expect(specs).toHaveLength(1);
		expect(specs[0]?.mounts.find((m) => m.target === "/space")).toBeDefined();
		expect(readFileSync(nas("Pictures", "Mine", "2026", "p.jpg"), "utf8")).toBe(
			"picture",
		);
		expect(existsSync(nas("Pictures", "iCloud"))).toBe(false);
		expect(stored().photos).toMatchObject({ folder: "Pictures/Mine" });
		expect(readOld(db)).toEqual([]);
		// and back again
		await mover().undo();
		expect(
			readFileSync(nas("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		expect(stored().photos).toMatchObject({ folder: "Pictures/iCloud" });
	});
});

describe("cutting the one folder of an older account in two", () => {
	const driveTo = {
		place: "home",
		share: null,
		folder: "iCloud Drive",
	} as const;
	const photosTo = {
		place: "share",
		share: "nas",
		folder: "Pictures/iCloud",
	} as const;
	beforeEach(async () => {
		mkdirSync(nas("Archive"));
		await icloud.connect({
			...account,
			destination: { share: "nas", folder: "Archive" },
		});
		db.$client.prepare("delete from backup_item where 0").run();
		put(nas("Archive", ".neo-account"), '"marker"');
		put(nas("Archive", "Drive", "Docs", "a.txt"), "doc");
		put(nas("Archive", "Photos", "2026", "p.jpg"), "pic");
		put(nas("Archive", "Hidden", "h.jpg"), "hid");
		put(
			nas("Archive", ".neo", "versions", "Drive", "Docs", "a.txt", "1"),
			"old doc",
		);
		put(
			nas("Archive", ".neo", "versions", "Photos", "2026", "p.jpg", "1"),
			"old pic",
		);
		put(nas("Archive", ".neo", "tmp", "left"), "junk");
		put(
			nas("Archive", ".neo", "files.json"),
			JSON.stringify({ "Drive/Docs/a.txt": 1, "Photos/2026/p.jpg": 2 }),
		);
		put(nas("Archive", ".neo", "library.json"), '{"assets":{},"albums":{}}');
		sameDisk = false;
	});

	it("gives each part its files, versions and lists, switches to separate folders, and keeps the old folder", async () => {
		const view = await start({
			part: "split",
			drive: driveTo,
			photos: photosTo,
		});
		expect(view.state).toBe("succeeded");
		expect(tree(home("iCloud Drive"))).toEqual({
			"Docs/a.txt": "doc",
			".neo/versions/Drive/Docs/a.txt/1": "old doc",
			".neo/account": '"marker"',
			".neo/files.json": JSON.stringify({ "Drive/Docs/a.txt": 1 }),
		});
		const pictures = tree(nas("Pictures", "iCloud"));
		expect(Object.keys(pictures).sort()).toEqual(
			[
				"2026/p.jpg",
				"Hidden/h.jpg",
				".neo/versions/Photos/2026/p.jpg/1",
				".neo/library.json",
				".neo/account",
				".neo/files.json",
			].sort(),
		);
		expect(JSON.parse(pictures[".neo/files.json"] as string)).toEqual({
			"Photos/2026/p.jpg": 2,
		});
		expect(stored()).toMatchObject({ drive: driveTo, photos: photosTo });
		expect(stored().destination).toBeUndefined();
		// the old folder was named once, and nothing in it was touched
		const old = readdirSync(nas()).filter((n) => OLD_NAME.test(n));
		expect(old).toHaveLength(1);
		expect(tree(nas(old[0] as string))["Drive/Docs/a.txt"]).toBe("doc");
		expect(
			db.$client
				.prepare("select count(*) as n from setting where key = 'storage.old'")
				.get(),
		).toMatchObject({ n: 1 });
	});

	it("is not for an account whose parts have folders of their own, and not through the NAS panel", async () => {
		await expect(
			mover().preview({ part: "drive", drive: driveTo }),
		).rejects.toThrow(/Cut it into/);
		await expect(
			mover().start({
				part: "split",
				drive: driveTo,
				photos: photosTo,
				how: "panel",
				confirmStack: false,
			}),
		).rejects.toThrow(/not an option/);
	});
});

describe("Immich's stack", () => {
	const to = {
		place: "share",
		share: "private",
		folder: "Pictures/iCloud",
	} as const;
	beforeEach(async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
			immich: IMMICH,
		});
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
		sameDisk = false;
	});

	it("shows the new line of an inline stack and waits for the owner's agreement before it changes anything", async () => {
		const preview = await mover().preview({ part: "photos", photos: to });
		expect(preview.stack).toMatchObject({
			mode: "auto",
			stack: "immich",
			oldLine: `- "${nas("Pictures", "iCloud")}:/external/icloud:ro"`,
			newLine: `- "${private_("Pictures", "iCloud")}:/external/icloud:ro"`,
			oldImportPath: "/external/icloud",
			newImportPath: "/external/icloud",
		});
		await expect(
			mover().start({
				part: "photos",
				photos: to,
				how: "neod",
				confirmStack: false,
			}),
		).rejects.toThrow(/stack/);
		expect(stack.calls).toEqual([]);
		expect(stack.text).toContain(nas("Pictures", "iCloud"));
	});

	it("warns that a stack cannot bind a folder in the home folder yet", async () => {
		const preview = await mover().preview({
			part: "photos",
			photos: { place: "home", share: null, folder: "Pictures/iCloud" },
		});
		expect(preview.notes.join(" ")).toMatch(
			/cannot bind a folder in your home folder/,
		);
	});

	it("makes a new revision and deploys it, then switches; the path Immich sees stays", async () => {
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("succeeded");
		expect(stack.calls).toEqual(["save", "deploy"]);
		expect(stack.text).toBe(composeWith(private_("Pictures", "iCloud")));
		expect(stored().photos).toMatchObject({ share: "private" });
		expect(
			readFileSync(private_("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		// the undo brings the stack back too
		await mover().undo();
		expect(stack.calls.at(-1)).toBe("rollback 3");
		expect(stack.text).toContain(nas("Pictures", "iCloud"));
		expect(stored().photos).toMatchObject({ share: "nas" });
	});

	it("leaves the settings alone when the deploy fails, and keeps the copy", async () => {
		stack.failDeploy = true;
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not deployed/);
		expect(stored().photos).toMatchObject({ share: "nas" });
		expect(existsSync(nas("Pictures", "iCloud", "2026", "p.jpg"))).toBe(true);
		expect(existsSync(private_("Pictures", "iCloud", "2026", "p.jpg"))).toBe(
			true,
		);
		expect(mover().state().error).toMatch(/not deployed/);
	});

	it("gives the line to put in by hand for a stack that is not inline, and waits for Done", async () => {
		stack.kind = "git";
		const preview = await mover().preview({ part: "photos", photos: to });
		expect(preview.stack).toMatchObject({
			mode: "manual",
			stack: "immich",
			newLine: `- "${private_("Pictures", "iCloud")}:/external/icloud:ro"`,
		});
		const { jobId } = await mover().start({
			part: "photos",
			photos: to,
			how: "neod",
			confirmStack: true,
		});
		await until(() => mover().state().waiting === "stack");
		// nothing is switched while it waits
		expect(stored().photos).toMatchObject({ share: "nas" });
		expect(stack.calls).toEqual([]);
		// the owner changed the file and deployed it
		containers = [immichContainer(private_("Pictures", "iCloud"))];
		mover().stackDone();
		expect((await settled(jobId)).state).toBe("succeeded");
		expect(stored().photos).toMatchObject({ share: "private" });
		expect(stack.calls).toEqual([]);
	});

	it("does not switch when Immich still does not see the new folder after Done", async () => {
		stack.kind = "git";
		const { jobId } = await mover().start({
			part: "photos",
			photos: to,
			how: "neod",
			confirmStack: true,
		});
		await until(() => mover().state().waiting === "stack");
		mover().stackDone();
		const view = await settled(jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/cannot see the new folder/);
		expect(stored().photos).toMatchObject({ share: "nas" });
	});

	it("needs no change to the file when Immich sees the new folder through a wider bind", async () => {
		containers = [
			{
				...immichContainer("/x"),
				mounts: [{ type: "bind", source: join(base, "mnt"), target: "/data" }],
			} as ContainerRecord,
		];
		const preview = await mover().preview({ part: "photos", photos: to });
		expect(preview.stack).toMatchObject({ mode: "none" });
	});
});

describe("a move in the NAS panel", () => {
	const to = {
		place: "share",
		share: "private",
		folder: "Pictures/iCloud",
	} as const;
	beforeEach(async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
		put(nas("Pictures", "iCloud", "2027", "q.jpg"), "second");
		sameDisk = false;
	});

	it("is not suggested before the owner says what the NAS is, then it is, with the paths to use in the panel", async () => {
		let preview = await mover().preview({ part: "photos", photos: to });
		expect(preview.suggestPanel).toBe(false);
		expect(preview.unknownPanelServer).toBe("192.168.1.5");
		mover().setPanel("192.168.1.5", "ugreen");
		preview = await mover().preview({ part: "photos", photos: to });
		expect(preview.suggestPanel).toBe(true);
		expect(preview.unknownPanelServer).toBeNull();
		expect(preview.panel).toEqual([
			{
				part: "photos",
				from: "nas/Pictures/iCloud",
				to: "private/Pictures/iCloud",
			},
		]);
		// "Ignore, copy anyway" is always possible
		expect((await start({ part: "photos", photos: to })).state).toBe(
			"succeeded",
		);
	});

	it("fingerprints, waits for `I moved it`, checks the new place, then switches (no old folder)", async () => {
		mover().setPanel("192.168.1.5", "ugreen");
		const { jobId } = await mover().start({
			part: "photos",
			photos: to,
			how: "panel",
			confirmStack: false,
		});
		await until(() => mover().state().waiting === "panel");
		expect(mover().state().panel).toEqual([
			{
				part: "photos",
				from: nas("Pictures", "iCloud"),
				to: private_("Pictures", "iCloud"),
			},
		]);
		expect(stored().photos).toMatchObject({ share: "nas" });
		// a run that would write into the folder waits meanwhile
		await expect(icloud.test()).rejects.toThrow(/busy/);
		// the owner moves it in the panel
		mkdirSync(private_("Pictures"), { recursive: true });
		renameSync(nas("Pictures", "iCloud"), private_("Pictures", "iCloud"));
		mover().panelDone();
		expect((await settled(jobId)).state).toBe("succeeded");
		expect(stored().photos).toMatchObject({ share: "private" });
		expect(specs).toHaveLength(0);
		expect(readOld(db)).toEqual([]);
		expect(mover().state().undo).toMatchObject({ canUndo: false, kept: [] });
		await expect(mover().undo()).rejects.toThrow(/nothing/);
	});

	it("switches nothing when the new place is not the same, and lets the owner put it right and press again", async () => {
		mover().setPanel("192.168.1.5", "ugreen");
		const { jobId } = await mover().start({
			part: "photos",
			photos: to,
			how: "panel",
			confirmStack: false,
		});
		await until(() => mover().state().waiting === "panel");
		mkdirSync(private_("Pictures"), { recursive: true });
		renameSync(nas("Pictures", "iCloud"), private_("Pictures", "iCloud"));
		// half of it arrived
		rmSync(private_("Pictures", "iCloud", "2027"), { recursive: true });
		mover().panelDone();
		const view = await settled(jobId);
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not the same/);
		expect(view.message).not.toMatch(/p\.jpg|q\.jpg/);
		expect(stored().photos).toMatchObject({ share: "nas" });
		// put right: the same fingerprint is used, the folder is not there to look at again
		put(private_("Pictures", "iCloud", "2027", "q.jpg"), "second");
		const again = await mover().start({
			part: "photos",
			photos: to,
			how: "panel",
			confirmStack: false,
		});
		await until(() => mover().state().waiting === "panel");
		mover().panelDone();
		expect((await settled(again.jobId)).state).toBe("succeeded");
		expect(stored().photos).toMatchObject({ share: "private" });
	});

	it("is not offered for a home folder, or when the panel is not suggested", async () => {
		await expect(
			mover().start({
				part: "photos",
				photos: to,
				how: "panel",
				confirmStack: false,
			}),
		).rejects.toThrow(/not an option/);
	});
});

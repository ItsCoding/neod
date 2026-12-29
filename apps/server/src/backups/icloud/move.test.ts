import { randomBytes } from "node:crypto";
import {
	cpSync,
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
import { MOVE_ERROR_TEXT, readOld } from "../../storage/move-folder.js";
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import { TakeoutStore } from "../takeout/store.js";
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
/** The next rename (a `/space` container) ends with EXDEV, as a rename across two mounts of one file system does. */
let exdevOnRename: boolean;
/** What the stack and the worker did, in the order it happened: `stack save`, `worker rename`, `worker back`, ... */
let events: string[];
/** Every `/space` container (the one rename) after this many fail to start, or never when null. */
let breakRenameAfter: number | null;
/** A test holds the rename back of a stopped move until it lets go. */
let holdRenameBack: Promise<void> | null;
/** Runs once, before the next worker container (a test that changes the iCloud page in the middle of an undo). */
let beforeNextRun: (() => Promise<void>) | null;
/** Called with each progress line of a copy (a test that changes the source while it is copied). */
let whileCopying: ((count: number) => void) | null;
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
	/** What each deploy was told the owner agreed to. */
	acks: string[][] = [];
	/** The folder each deploy's tick was about. */
	folders: (string | undefined)[] = [];
	failDeploy = false;
	failRollback = false;
	/** The rollback stops for the owner's approval: its job ends well and nothing is deployed. */
	parkRollback = false;
	/** The deploy works but Immich's container does not get the new bind (a stack that does not apply the line). */
	ignoreDeploy = false;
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
		events.push("stack save");
		if (base !== `sha-${this.text.length}`) throw new Error("the file changed");
		this.revisions.set(this.rev, this.text);
		this.text = text;
	}
	async deploy(_name: string, acknowledge: string[] = [], folder?: string) {
		this.acks.push(acknowledge);
		this.folders.push(folder);
		this.calls.push("deploy");
		events.push("stack deploy");
		if (this.failDeploy) return { jobId: await failedJob() };
		this.rev += 1;
		if (!this.ignoreDeploy) this.onDeployed(this.text);
		return { jobId: await succeededJob() };
	}
	async rollback(_name: string, rev: number) {
		this.calls.push(`rollback ${rev}`);
		events.push("stack rollback");
		if (this.failRollback) return { jobId: await failedJob() };
		if (this.parkRollback) {
			const jobId = fakeJob("succeeded");
			const view = doneJobs.get(jobId) as JobView;
			doneJobs.set(jobId, { ...view, result: { result: "needs-approval" } });
			return { jobId };
		}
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
	exdevOnRename = false;
	events = [];
	breakRenameAfter = null;
	holdRenameBack = null;
	beforeNextRun = null;
	whileCopying = null;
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
		events.push(`worker ${spec.name?.split("-").at(-1)}`);
		const before = beforeNextRun;
		beforeNextRun = null;
		await before?.();
		// the container that renames the old folder cannot start
		if (breakAside && spec.mounts.some((m) => m.target === "/parent"))
			return { code: 125 };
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
		if (spec.mounts.some((m) => m.target === "/space")) {
			const seen = specs.filter((s) =>
				s.mounts.some((m) => m.target === "/space"),
			).length;
			if (breakRenameAfter !== null && seen > breakRenameAfter)
				return { code: 125 };
			// the second rename of a move is the one that puts the folder back
			if (holdRenameBack && seen > 1) await holdRenameBack;
		}
		if (whileCopying && spec.mounts.some((m) => m.target === "/from")) {
			const line = spec.onLine;
			let copied = 0;
			spec.onLine = (text) => {
				line(text);
				if (text.includes('"event":"progress"')) {
					copied += 1;
					whileCopying?.(copied);
				}
			};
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
		// the files are written as the owner of the new folder: the share is neod's, so the copy is neo, not the login user whose
		// folder it is read from; no extra group, no network, and the old folder is mounted read only
		const copy = specs.find((s) => s.mounts.some((m) => m.target === "/from"));
		expect(copy).toMatchObject({ network: "none" });
		expect(copy?.user).not.toBe("1000:1001");
		expect(copy?.groupAdd).toBeUndefined();
		expect(copy?.mounts.find((m) => m.target === "/from")).toMatchObject({
			readOnly: true,
		});
		// the old folder is renamed by its own owner, the login user
		const aside = specs.find((s) =>
			s.mounts.some((m) => m.target === "/parent"),
		);
		expect(aside).toMatchObject({ user: "1000:1001" });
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

	it("is refused when the folders were changed after the move; nothing is touched", async () => {
		await start({ part: "drive", drive: target });
		const other = {
			place: "home",
			share: null,
			folder: "Other Drive",
		} as const;
		await icloud.update({
			drive: other,
			content: { ...content, photos: false },
			immich: null,
		});
		const folders = readdirSync(home());
		await expect(mover().undo()).rejects.toThrow(/changed after the move/);
		expect(stored().drive).toMatchObject({ folder: "Other Drive" });
		expect(readdirSync(home())).toEqual(folders);
		expect(mover().state().undo).not.toBeNull();
	});

	it("does not overwrite folders changed on the iCloud page while it runs", async () => {
		await start({ part: "drive", drive: target });
		const other = {
			place: "home",
			share: null,
			folder: "Other Drive",
		} as const;
		beforeNextRun = async () => {
			await icloud.update({
				drive: other,
				content: { ...content, photos: false },
				immich: null,
			});
		};
		await expect(mover().undo()).rejects.toThrow(/while the undo ran/);
		expect(beforeNextRun).toBeNull();
		expect(stored().drive).toMatchObject({ folder: "Other Drive" });
		// the old folder is back, so the undo is finished: it is not offered again and a second press does not claim to do anything
		expect(
			readFileSync(home("iCloud Drive", "Documents", "note.txt"), "utf8"),
		).toBe("a note");
		expect(mover().state().undo).toBeNull();
		await expect(mover().undo()).rejects.toThrow(/nothing neod can undo/);
		expect(stored().drive).toMatchObject({ folder: "Other Drive" });
	});

	it("is refused for a move row written before the folders were kept with it", async () => {
		await start({ part: "drive", drive: target });
		const row = db.$client
			.prepare("select value from setting where key = 'storage.move.icloud'")
			.get() as { value: string };
		const parsed = JSON.parse(row.value);
		parsed.last.after = undefined;
		db.$client
			.prepare("update setting set value = ? where key = 'storage.move.icloud'")
			.run(JSON.stringify(parsed));
		await expect(mover().undo()).rejects.toThrow(/cannot be undone/);
		expect(stored().drive).toEqual(target);
	});

	it("puts back only the folders: what was changed meanwhile stays", async () => {
		await start({ part: "drive", drive: target });
		await icloud.update({
			drive: target,
			content: { ...content, photos: false, driveFolders: ["Documents"] },
			immich: null,
			notifyBefore: false,
		});
		await mover().undo();
		expect(stored().drive).toEqual(drive);
		expect(stored().content.driveFolders).toEqual(["Documents"]);
		expect(readdirSync(home()).some((n) => OLD_NAME.test(n))).toBe(false);
	});

	it("is gone when the account is disconnected: another Apple ID is not offered it", async () => {
		await start({ part: "drive", drive: target });
		expect(mover().state().undo).not.toBeNull();
		icloud.disconnect();
		expect(mover().state().undo).toBeNull();
		expect(
			db.$client
				.prepare("select value from setting where key = 'storage.move.icloud'")
				.get(),
		).toBeUndefined();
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

	it("is a copy, not a rename, between two shares whose file system id is the same (two mounts of one NAS volume)", async () => {
		// the fake disk id is the same everywhere (`sameDisk`), as the NFS client shows it for two exports of one volume
		const preview = await mover().preview({
			part: "photos",
			photos: { place: "share", share: "private", folder: "Pictures/iCloud" },
		});
		expect(preview.legs[0]?.sameFs).toBe(false);
		const view = await start({
			part: "photos",
			photos: { place: "share", share: "private", folder: "Pictures/iCloud" },
		});
		expect(view.state).toBe("succeeded");
		expect(specs.some((s) => s.mounts.some((m) => m.target === "/space"))).toBe(
			false,
		);
		expect(
			readFileSync(private_("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		expect(mover().state().undo?.kept).toHaveLength(1);
	});

	it("falls back to a copy when a planned rename ends with EXDEV; nothing is left half done", async () => {
		exdevOnRename = true;
		const view = await start({
			part: "photos",
			photos: { place: "share", share: "nas", folder: "Pictures/Mine" },
		});
		expect(view.state).toBe("succeeded");
		// the rename was tried once, then the folder was copied and checked
		expect(
			specs.filter((s) => s.mounts.some((m) => m.target === "/space")),
		).toHaveLength(1);
		expect(specs.some((s) => s.mounts.some((m) => m.target === "/from"))).toBe(
			true,
		);
		expect(readFileSync(nas("Pictures", "Mine", "2026", "p.jpg"), "utf8")).toBe(
			"picture",
		);
		// the old folder stays beside itself under its new name, the settings follow, and no half-done rename is remembered
		expect(
			readdirSync(nas("Pictures")).some((n) => /^_old-\d{8}-iCloud/.test(n)),
		).toBe(true);
		expect(stored().photos).toMatchObject({ folder: "Pictures/Mine" });
		const row = db.$client
			.prepare("select value from setting where key = 'storage.move.icloud'")
			.get() as { value: string };
		expect(JSON.parse(row.value).half ?? null).toBeNull();
		expect(mover().state().undo).toMatchObject({ canUndo: true });
		expect(mover().state().undo?.kept).toHaveLength(1);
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

	it("refuses while a Google Photos location exists that still reads the one folder, and says why", async () => {
		const takeout = new TakeoutStore(db, Date.now);
		takeout.patch({
			settings: {
				source: { share: null, folder: "google" },
				archive: { share: null, folder: "copy" },
				archiveId: null,
				immich: null,
			},
		});
		const input = { part: "split", drive: driveTo, photos: photosTo } as const;
		await expect(mover().preview(input)).rejects.toThrow(
			/Google Photos still reads this folder/,
		);
		await expect(
			mover().start({ how: "neod", confirmStack: false, ...input }),
		).rejects.toThrow(/Google Photos still reads this folder/);
		// nothing was started, and the account keeps its one folder
		expect(jobs.activeParams("icloud.move")).toEqual([]);
		expect(stored().legacy).not.toBeNull();
		// without a Takeout the same cut is allowed
		takeout.patch({ settings: null });
		await expect(mover().preview(input)).resolves.toBeDefined();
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

	it("says that Immich's stack will bind a folder in the home folder, and what the owner confirms by starting", async () => {
		const preview = await mover().preview({
			part: "photos",
			photos: { place: "home", share: null, folder: "Pictures/iCloud" },
		});
		const notes = preview.notes.join(" ");
		expect(notes).toMatch(/will bind a folder in your home folder/);
		expect(notes).toMatch(/uses your home folder/);
		expect(notes).not.toMatch(/cannot bind|would be refused/);
		// a Photos folder on a share has no such note
		const onShare = await mover().preview({ part: "photos", photos: to });
		expect(onShare.notes.join(" ")).not.toMatch(/home folder/);
	});

	it("deploys Immich's stack with the home folder finding acknowledged, and only then", async () => {
		const view = await start({
			part: "photos",
			photos: { place: "home", share: null, folder: "Pictures/iCloud" },
			confirmStack: true,
		});
		expect(view.state).toBe("succeeded");
		expect(stack.acks).toEqual([["bind_outside_roots"]]);
		expect(stack.folders).toEqual([expect.stringMatching(/Pictures\/iCloud$/)]);
	});

	it("acknowledges nothing for a Photos folder on a share", async () => {
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("succeeded");
		expect(stack.acks).toEqual([[]]);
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

	it("finds the chosen Immich by its project and service when a power cut left it another name", async () => {
		const [now] = containers as [ContainerRecord];
		containers = [{ ...now, name: `0123456789ab_${now.name}` }];
		// the settings can be saved without choosing it again, and without its key
		await icloud.update({
			content: { ...content, drive: false },
			photos,
			immich: { ...IMMICH, key: "" },
		});
		expect(stored().immich).toMatchObject({
			container: IMMICH.container,
			project: "immich",
			service: "immich-server",
		});
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("succeeded");
		expect(stack.calls).toEqual(["save", "deploy"]);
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

describe("a move that is one rename, and then fails", () => {
	const to = {
		place: "share",
		share: "nas",
		folder: "Pictures/Mine",
	} as const;
	const keptStart = (jobStack: boolean) =>
		mover().start({
			part: "photos",
			photos: to,
			how: "neod",
			confirmStack: jobStack,
		});
	beforeEach(async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
			immich: IMMICH,
		});
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
	});

	it("puts the folder back, then the stack, when the deploy fails: the name and the settings agree and a new start works", async () => {
		stack.failDeploy = true;
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/not deployed/);
		expect(view.message).toMatch(/put back/);
		expect(
			readFileSync(nas("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		expect(existsSync(nas("Pictures", "Mine"))).toBe(false);
		expect(stored().photos).toMatchObject({ folder: "Pictures/iCloud" });
		expect(stack.text).toBe(composeWith(nas("Pictures", "iCloud")));
		// the folder is back before the stack is: Docker would make a missing bind folder itself
		expect(events).toEqual([
			"worker rename",
			"stack save",
			"stack deploy",
			"worker rename",
			"stack rollback",
		]);
		expect(mover().state().undo).toBeNull();
		stack.failDeploy = false;
		const again = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(again.state).toBe("succeeded");
		expect(stored().photos).toMatchObject({ folder: "Pictures/Mine" });
	});

	it("puts the folder back when the owner stops it while it waits for Immich's stack", async () => {
		stack.kind = "git";
		const { jobId } = await keptStart(true);
		await until(() => mover().state().waiting === "stack");
		expect(existsSync(nas("Pictures", "Mine", "2026", "p.jpg"))).toBe(true);
		await jobs.cancel(jobId);
		await settled(jobId);
		// the job ends at once; what it puts back is done a little later
		await until(() => mover().state().error !== null);
		expect(existsSync(nas("Pictures", "iCloud", "2026", "p.jpg"))).toBe(true);
		expect(existsSync(nas("Pictures", "Mine"))).toBe(false);
		expect(stored().photos).toMatchObject({ folder: "Pictures/iCloud" });
		expect(events).toEqual(["worker rename", "worker rename"]);
		expect(stack.calls).toEqual([]);
	});

	it("lets no new start in from the moment of the stop until the folder is put back", async () => {
		stack.kind = "git";
		let release: () => void = () => {};
		holdRenameBack = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { jobId } = await keptStart(true);
		await until(() => mover().state().waiting === "stack");
		await jobs.cancel(jobId);
		await settled(jobId);
		// the job has ended, the folder is not back yet
		expect(existsSync(nas("Pictures", "Mine", "2026", "p.jpg"))).toBe(true);
		await expect(keptStart(true)).rejects.toThrow(/busy: .* being moved/);
		expect(existsSync(nas("Pictures", "Mine", "2026", "p.jpg"))).toBe(true);
		release();
		await until(() => mover().state().error !== null);
		expect(existsSync(nas("Pictures", "iCloud", "2026", "p.jpg"))).toBe(true);
		// now a new start is allowed again
		holdRenameBack = null;
		const again = await keptStart(true);
		await until(() => mover().state().waiting === "stack");
		containers = [immichContainer(nas("Pictures", "Mine"))];
		mover().stackDone();
		expect((await settled(again.jobId)).state).toBe("succeeded");
	});

	it("can be started again where it was when the folder cannot be put back, and leaves the stack alone meanwhile", async () => {
		stack.kind = "git";
		breakRenameAfter = 1;
		const { jobId } = await keptStart(true);
		await until(() => mover().state().waiting === "stack");
		await jobs.cancel(jobId);
		await settled(jobId);
		await until(() => mover().state().error !== null);
		expect(mover().state().error).toMatch(/could not be put back/);
		// the folder is where the move left it; nothing else changed
		expect(existsSync(nas("Pictures", "Mine", "2026", "p.jpg"))).toBe(true);
		expect(stored().photos).toMatchObject({ folder: "Pictures/iCloud" });
		expect(stack.calls).toEqual([]);
		// starting again does not look for the old folder: it goes on from the new place
		breakRenameAfter = null;
		events = [];
		const again = await keptStart(true);
		await until(() => mover().state().waiting === "stack");
		containers = [immichContainer(nas("Pictures", "Mine"))];
		mover().stackDone();
		expect((await settled(again.jobId)).state).toBe("succeeded");
		expect(events).toEqual([]);
		expect(stored().photos).toMatchObject({ folder: "Pictures/Mine" });
		const row = db.$client
			.prepare("select value from setting where key = 'storage.move.icloud'")
			.get() as { value: string };
		expect(JSON.parse(row.value).half ?? null).toBeNull();
		await mover().undo();
		expect(existsSync(nas("Pictures", "iCloud", "2026", "p.jpg"))).toBe(true);
	});
});

describe("a move that is written as the owner of the new folder", () => {
	const copyOf = () =>
		specs.find((s) => s.mounts.some((m) => m.target === "/from"));
	beforeEach(() => {
		sameDisk = false;
	});

	it("writes into a folder of the login user as the login user, also from a folder of neod's", async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
		const view = await start({
			part: "photos",
			photos: { place: "home", share: null, folder: "Pictures/iCloud" },
		});
		expect(view.state).toBe("succeeded");
		expect(copyOf()).toMatchObject({ user: "1000:1001" });
		expect(copyOf()?.groupAdd).toHaveLength(1);
	});

	it("writes as the login user while the account's worker will run as the login user (Drive stays in the home folder)", async () => {
		await icloud.connect({ ...account, drive, photos });
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
		const view = await start({
			part: "photos",
			photos: { place: "share", share: "private", folder: "Pictures/iCloud" },
		});
		expect(view.state).toBe("succeeded");
		expect(copyOf()).toMatchObject({ user: "1000:1001" });
	});

	it("says in plain words that a folder of the home folder may have to be moved by hand, and never points to the NAS panel", async () => {
		await icloud.connect({
			...account,
			content: { ...content, photos: false },
			drive,
		});
		const target = {
			place: "share",
			share: "nas",
			folder: "Moved/iCloud Drive",
		} as const;
		const preview = await mover().preview({ part: "drive", drive: target });
		expect(preview.notes.join(" ")).toMatch(/written as the owner/);
		expect(preview.notes.join(" ")).toMatch(/move it by hand/);
		expect(preview.notes.join(" ")).not.toMatch(/NAS panel/);
		expect(MOVE_ERROR_TEXT.source_unreadable).toMatch(/by hand/);
		expect(MOVE_ERROR_TEXT.source_unreadable).not.toMatch(/NAS panel/);
	});

	it("is a copy, not a rename, between a share of neod's and the Home share, even on one disk", async () => {
		sameDisk = true;
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "private" };
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		put(nas("Pictures", "iCloud", "2026", "p.jpg"), "picture");
		const target = {
			place: "share",
			share: "private",
			folder: "Pictures/iCloud",
		} as const;
		const preview = await mover().preview({ part: "photos", photos: target });
		expect(preview.legs[0]).toMatchObject({ sameFs: false });
		expect(preview.notes.join(" ")).toMatch(/written as the owner/);
		expect((await start({ part: "photos", photos: target })).state).toBe(
			"succeeded",
		);
		expect(copyOf()).toMatchObject({ user: "1000:1001" });
		expect(specs.some((s) => s.mounts.some((m) => m.target === "/space"))).toBe(
			false,
		);
	});
});

describe("a folder that is written to while it is copied", () => {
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
		for (let n = 0; n < 3; n += 1)
			put(home("iCloud Drive", `f${n}.txt`), `data ${n}`);
		sameDisk = false;
	});

	it("copies and checks a file that was added meanwhile before it switches", async () => {
		whileCopying = (n) => {
			if (n === 1) put(home("iCloud Drive", "late", "added.txt"), "late");
		};
		const view = await start({ part: "drive", drive: target });
		expect(view.state).toBe("succeeded");
		expect(tree(nas("Moved", "iCloud Drive"))["late/added.txt"]).toBe("late");
		const old = readdirSync(home()).find((n) => OLD_NAME.test(n)) as string;
		expect(readFileSync(home(old, "late", "added.txt"), "utf8")).toBe("late");
	});

	it("switches nothing and leaves the old folder under its name when the folder keeps changing", async () => {
		let more = 0;
		whileCopying = () => {
			more += 1;
			put(home("iCloud Drive", `more${more}.txt`), "more");
		};
		const view = await start({ part: "drive", drive: target });
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/changed/);
		expect(stored().drive).toEqual(drive);
		expect(existsSync(home("iCloud Drive", "f0.txt"))).toBe(true);
		expect(readdirSync(home()).some((n) => OLD_NAME.test(n))).toBe(false);
		expect(mover().state().undo).toBeNull();
	});
});

describe("a move that fails after Immich's stack was changed", () => {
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

	it("rolls the stack back to the revision it had, and says so", async () => {
		stack.failDeploy = true;
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("failed");
		expect(stack.calls).toEqual(["save", "deploy", "rollback 3"]);
		expect(stack.text).toBe(composeWith(nas("Pictures", "iCloud")));
		expect(view.message).toMatch(/put back as it was/);
		expect(stored().photos).toMatchObject({ share: "nas" });
	});

	it("rolls the stack back when Immich still does not see the new folder after the deploy", async () => {
		stack.ignoreDeploy = true;
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/cannot see the new folder/);
		expect(stack.calls).toEqual(["save", "deploy", "rollback 3"]);
		expect(stack.text).toBe(composeWith(nas("Pictures", "iCloud")));
		expect(stored().photos).toMatchObject({ share: "nas" });
	});

	it("does not claim the stack is as it was when the rollback waits for the owner", async () => {
		stack.failDeploy = true;
		stack.parkRollback = true;
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("failed");
		expect(view.message).not.toMatch(/put back as it was/);
		expect(view.message).toMatch(/waits for your approval/);
	});

	it("does not claim the stack is as it was when it could not be rolled back", async () => {
		stack.failDeploy = true;
		stack.failRollback = true;
		const view = await start({
			part: "photos",
			photos: to,
			confirmStack: true,
		});
		expect(view.state).toBe("failed");
		expect(view.message).toMatch(/could not be rolled back/);
		expect(view.message).not.toMatch(/put back as it was/);
	});

	it("says that a stack the owner changed by hand stays as it is", async () => {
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
		expect(view.message).toMatch(/changed by you/);
	});
});

describe("undoing a move with Immich's stack", () => {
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
		await start({ part: "photos", photos: to, confirmStack: true });
		events = [];
	});

	it("gives the old folder its name back before the stack is rolled back", async () => {
		await mover().undo();
		expect(events).toEqual(["worker back", "stack rollback"]);
		expect(
			readFileSync(nas("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		expect(stored().photos).toMatchObject({ share: "nas" });
	});

	it("takes away an empty folder Docker made at the old name, and never picks another name", async () => {
		mkdirSync(nas("Pictures", "iCloud"));
		await mover().undo();
		expect(
			readFileSync(nas("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		expect(existsSync(nas("Pictures", "iCloud-2"))).toBe(false);
		expect(readdirSync(nas("Pictures")).some((n) => /-\d$/.test(n))).toBe(
			false,
		);
	});

	it("stops with nothing changed when the old name holds anything else", async () => {
		put(nas("Pictures", "iCloud", "mine.txt"), "mine");
		await expect(mover().undo()).rejects.toThrow(/taken/);
		expect(events).toEqual([]);
		expect(stack.calls.at(-1)).toBe("deploy");
		expect(stored().photos).toMatchObject({ share: "private" });
		expect(readdirSync(nas("Pictures")).some((n) => OLD_NAME.test(n))).toBe(
			true,
		);
		expect(readFileSync(nas("Pictures", "iCloud", "mine.txt"), "utf8")).toBe(
			"mine",
		);
		expect(mover().state().undo).not.toBeNull();
		// when the owner has cleared the name, the undo works
		rmSync(nas("Pictures", "iCloud"), { recursive: true });
		await mover().undo();
		expect(stored().photos).toMatchObject({ share: "nas" });
	});

	it("says it when the stack cannot be rolled back after the folder is back, and a second undo finishes", async () => {
		stack.failRollback = true;
		await expect(mover().undo()).rejects.toThrow(
			/folder is back.*could not be rolled back/s,
		);
		expect(
			readFileSync(nas("Pictures", "iCloud", "2026", "p.jpg"), "utf8"),
		).toBe("picture");
		expect(stored().photos).toMatchObject({ share: "private" });
		expect(mover().state().undo).not.toBeNull();
		stack.failRollback = false;
		await mover().undo();
		expect(stored().photos).toMatchObject({ share: "nas" });
		expect(stack.text).toBe(composeWith(nas("Pictures", "iCloud")));
		expect(mover().state().undo).toBeNull();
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

describe("a move in the NAS panel that fails at Immich's stack", () => {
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
		mover().setPanel("192.168.1.5", "ugreen");
	});

	/** The owner has the folder moved in the panel (or copied there, when `keep` is set) and says so. */
	async function movedInPanel(keep = false) {
		const { jobId } = await mover().start({
			part: "photos",
			photos: to,
			how: "panel",
			confirmStack: true,
		});
		await until(() => mover().state().waiting === "panel");
		mkdirSync(private_("Pictures"), { recursive: true });
		if (keep)
			cpSync(nas("Pictures", "iCloud"), private_("Pictures", "iCloud"), {
				recursive: true,
			});
		else renameSync(nas("Pictures", "iCloud"), private_("Pictures", "iCloud"));
		return jobId;
	}

	it("keeps the stack on the new folder when the old folder is gone, and a second start finishes", async () => {
		stack.failDeploy = true;
		const jobId = await movedInPanel();
		mover().panelDone();
		const view = await settled(jobId);
		expect(view.state).toBe("failed");
		// no rollback: Docker would make an empty folder where the old one was
		expect(stack.calls).toEqual(["save", "deploy"]);
		expect(stack.text).toBe(composeWith(private_("Pictures", "iCloud")));
		expect(existsSync(nas("Pictures", "iCloud"))).toBe(false);
		expect(view.message).toMatch(/stays on the new folder/);
		expect(view.message).not.toMatch(/put back as it was/);
		expect(stored().photos).toMatchObject({ share: "nas" });
		// the answer is kept: pressing Start again checks the new place and goes on
		stack.failDeploy = false;
		const again = await mover().start({
			part: "photos",
			photos: to,
			how: "panel",
			confirmStack: true,
		});
		expect((await settled(again.jobId)).state).toBe("succeeded");
		expect(stored().photos).toMatchObject({ share: "private" });
		expect(stack.text).toBe(composeWith(private_("Pictures", "iCloud")));
	});

	it("keeps the stack on the new folder when something empty is at the old name", async () => {
		stack.failDeploy = true;
		const jobId = await movedInPanel();
		// what Docker makes for a bind to a folder that is not there
		mkdirSync(nas("Pictures", "iCloud"));
		mover().panelDone();
		const view = await settled(jobId);
		expect(view.state).toBe("failed");
		expect(stack.calls).toEqual(["save", "deploy"]);
		expect(stack.text).toBe(composeWith(private_("Pictures", "iCloud")));
		expect(view.message).toMatch(/stays on the new folder/);
	});

	it("rolls the stack back when the old folder is still there", async () => {
		stack.failDeploy = true;
		const jobId = await movedInPanel(true);
		mover().panelDone();
		const view = await settled(jobId);
		expect(view.state).toBe("failed");
		expect(stack.calls).toEqual(["save", "deploy", "rollback 3"]);
		expect(stack.text).toBe(composeWith(nas("Pictures", "iCloud")));
		expect(view.message).toMatch(/put back as it was/);
		expect(stored().photos).toMatchObject({ share: "nas" });
	});
});

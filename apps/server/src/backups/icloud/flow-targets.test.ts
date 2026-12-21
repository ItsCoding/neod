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
import { join } from "node:path";
import { createHost, type RunOnceSpec } from "@neo/host";
import {
	EMPTY_STORAGE_LAYOUT,
	ICLOUD_ITEM_ID,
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
import type { ItemsService } from "../items/service.js";
import { wireBackupItems } from "../items/wiring.js";
import { userOfProcess } from "./jobs.js";
import { accountDigest } from "./paths.js";
import type { ICloudService } from "./service.js";
import { wireICloud } from "./wiring.js";

// Drive and Photos in folders of their own, through the server with the mock host's worker: a folder in the login user's home
// folder (looked at only through the file service), a folder on a share, who the worker is, and an account that keeps one folder.

const HOME = "/home/user";
const GiB = 2 ** 30;

let base: string;
let db: Db;
let jobs: JobService;
let items: ItemsService;
let icloud: ICloudService;
let specs: RunOnceSpec[];
let seen: { mode: number; group: number; world: boolean }[];
/** The mode of the verification code file, caught while the (mock) worker waits for it. */
let codeMode: number | undefined;
let takeoutFolders: string[];
let homeDown: boolean;
let layout: StorageLayout;
let free: { total: number; free: number };
const files = () => join(base, "files");
const home = (...parts: string[]) => join(files(), HOME, ...parts);
const nas = (...parts: string[]) => join(base, "mnt", "nas", ...parts);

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

async function setup(withHome = true) {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-icloud-targets-")));
	for (const dir of [
		"local",
		"jobs",
		"files/home/user",
		"mnt/nas/Pictures/iCloud",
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
	takeoutFolders = [];
	homeDown = false;
	free = { total: 1000 * GiB, free: 900 * GiB };
	const service = new FilesService({
		user: "tester",
		maxUploadBytes: 1024,
		executor: createLocalExecutor({
			root: join(base, "files"),
			user: "tester",
		}),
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
		// the size of the disk is the test's to choose
		statfs: async (path: string) => ({
			...(await service.statfs(path)),
			totalBytes: free.total,
			freeBytes: free.free,
		}),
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
			list: async () => [{ spec: { name: "nas" }, foreign: false }],
			ensureMounted: async () => undefined,
		} as never,
		...(withHome
			? {
					home: {
						targets: new HomeTargets({ files: homeFiles }),
						files: homeFiles,
					},
				}
			: {}),
		layout: () => layout,
		takeoutFolders: () => takeoutFolders,
		mock: {
			localRoot: join(base, "local"),
			homeRoot: join(base, "files"),
			sharesRoot: join(base, "mnt"),
			mountinfo: async () =>
				`36 35 0:30 / ${join(base, "mnt", "nas")} rw - nfs4 server:/export rw\n`,
			// the legacy folder's disk (on this host): as big as the test says
			statfs: async () => ({
				blocks: (1000 * GiB) / 4096,
				bsize: 4096,
				bavail: (900 * GiB) / 4096,
			}),
			systemPaths: [base],
		},
		retryMs: [1, 1],
	});
	// what the container is told: the mock worker plays it, this looks at what it was given
	specs = [];
	seen = [];
	codeMode = undefined;
	const inner = host.docker.runOnce;
	host.docker.runOnce = async (spec) => {
		specs.push(spec);
		const job = spec.mounts.find((m) => m.target === "/job")?.source;
		if (job) {
			for (const name of readdirSync(job, { recursive: true }) as string[]) {
				const info = statSync(join(job, name));
				seen.push({
					mode: info.mode & 0o7777,
					group: info.gid,
					world: (info.mode & 0o007) !== 0,
				});
			}
			const top = statSync(job);
			seen.push({
				mode: top.mode & 0o7777,
				group: top.gid,
				world: (top.mode & 0o007) !== 0,
			});
		}
		// the mock worker takes the code and removes it within 100 ms: look for it more often than that
		const timer = setInterval(() => {
			try {
				if (job) codeMode ??= statSync(join(job, "code")).mode & 0o7777;
			} catch {
				// not there yet
			}
		}, 5);
		try {
			return await inner(spec);
		} finally {
			clearInterval(timer);
		}
	};
}

beforeEach(() => setup());
afterEach(async () => {
	items.stop();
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

async function until<T>(read: () => Promise<T | null | undefined>): Promise<T> {
	for (let i = 0; i < 300; i += 1) {
		const value = await read();
		if (value) return value;
		await new Promise((r) => setTimeout(r, 20));
	}
	throw new Error("it never happened");
}

async function run(): Promise<JobView> {
	const { jobId } = await items.runNow(ICLOUD_ITEM_ID);
	await until(async () => (await icloud.view()).active?.code);
	await icloud.verifyCode(jobId, "123456");
	return ended(jobId);
}

const storedConfig = () =>
	JSON.parse(
		(
			db.$client
				.prepare("select config from backup_item where id = ?")
				.get(ICLOUD_ITEM_ID) as { config: string }
		).config,
	);

describe("connecting with a folder for each part", () => {
	it("makes the folder in the home folder as the login user and stores no legacy folder", async () => {
		await icloud.connect({ ...account, drive, photos });
		expect(existsSync(home("iCloud Drive"))).toBe(true);
		expect(storedConfig()).toMatchObject({ drive, photos });
		expect(storedConfig().destination).toBeUndefined();
		const view = (await icloud.view()).account;
		expect(view).toMatchObject({
			legacy: null,
			drive: { target: drive, path: `${HOME}/iCloud Drive` },
			photos: { target: photos },
			path: join(base, "mnt", "nas", "Pictures", "iCloud"),
		});
		// the disk of a folder in the home folder is neo's own disk here: a tenth of it is kept free
		expect(view?.drive?.disk).toMatchObject({ withNeo: true });
	});

	it("takes only Drive, or only Photos", async () => {
		await icloud.connect({
			...account,
			content: { ...content, photos: false },
			drive,
		});
		expect((await icloud.view()).account).toMatchObject({
			drive: { target: drive },
			photos: null,
		});
	});

	it("refuses a link in the home folder, an archive of somebody else, a used folder, and a missing home folder", async () => {
		mkdirSync(home("elsewhere"));
		symlinkSync(home("elsewhere"), home("iCloud Drive"));
		await expect(icloud.connect({ ...account, drive, photos })).rejects.toThrow(
			/link/,
		);
		rmSync(home("iCloud Drive"));
		mkdirSync(home("iCloud Drive"));
		writeFileSync(home("iCloud Drive", "mine.txt"), "x");
		await expect(icloud.connect({ ...account, drive, photos })).rejects.toThrow(
			/empty folder/,
		);
		expect(readFileSync(home("iCloud Drive", "mine.txt"), "utf8")).toBe("x");
		rmSync(home("iCloud Drive", "mine.txt"));
		await icloud.connect({ ...account, drive, photos });
		expect((await icloud.view()).account).not.toBeNull();
		await items.stop();
		await jobs.stop();
		rmSync(base, { recursive: true, force: true });
		await setup(false);
		await expect(icloud.connect({ ...account, drive, photos })).rejects.toThrow(
			/home folder is not available/,
		);
	});

	it("refuses an old-style folder next to the new ones, and folders inside each other", async () => {
		await expect(
			icloud.connect({
				...account,
				destination: { share: null, folder: "me" },
				drive,
				photos,
			}),
		).rejects.toThrow();
		await expect(
			icloud.connect({
				...account,
				drive,
				photos: { ...drive, folder: "iCloud Drive/Pictures" },
			}),
		).rejects.toThrow();
	});

	it("refuses a folder in or around a folder of the Google Photos import, at connecting and at changing", async () => {
		const copy = nas("Pictures", "iCloud", "Google Photos");
		takeoutFolders = [copy, nas("Takeout")];
		// the Photos folder is the parent of the import's copy
		await expect(icloud.connect({ ...account, drive, photos })).rejects.toThrow(
			/Google Photos import/,
		);
		// the other way round: the Photos folder is inside the import's copy
		takeoutFolders = [nas("Pictures")];
		await expect(icloud.connect({ ...account, drive, photos })).rejects.toThrow(
			/Google Photos import/,
		);
		// a share's paths are compared without regard to case
		takeoutFolders = [nas("pictures", "icloud")];
		await expect(icloud.connect({ ...account, drive, photos })).rejects.toThrow(
			/Google Photos import/,
		);
		expect((await icloud.view()).account).toBeNull();
		// apart from each other, it connects; a move into the import's folder is then refused too
		takeoutFolders = [nas("Takeout")];
		await icloud.connect({ ...account, drive, photos });
		mkdirSync(nas("Takeout", "iCloud"), { recursive: true });
		await expect(
			icloud.update({
				content,
				immich: null,
				drive,
				photos: { ...photos, folder: "Takeout/iCloud" },
			}),
		).rejects.toThrow(/Google Photos import/);
	});

	it("refuses an old-style folder in the import's folder too", async () => {
		mkdirSync(nas("Takeout", "old"), { recursive: true });
		takeoutFolders = [nas("Takeout")];
		await expect(
			icloud.connect({
				...account,
				destination: { share: "nas", folder: "Takeout/old" },
			}),
		).rejects.toThrow(/Google Photos import/);
	});

	it("does not take the folder of a disconnected single-folder account for a new account's folder", async () => {
		mkdirSync(nas("Pictures", "iCloud", "Drive"), { recursive: true });
		writeFileSync(
			nas("Pictures", "iCloud", ".neo-account"),
			JSON.stringify(accountDigest("me@example.com")),
		);
		await expect(
			icloud.connect({
				...account,
				content: { ...content, drive: false },
				photos,
			}),
		).rejects.toThrow(/single-folder archive/);
		// a legacy folder that has no folder of the new kind in it is still one of this account's
		rmSync(nas("Pictures", "iCloud", "Drive"), { recursive: true });
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
	});

	it("suggests Drive in the home folder and Photos on the Home share", async () => {
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "nas" };
		expect(icloud.suggestions()).toEqual({
			drive,
			photos: { place: "share", share: "nas", folder: "Pictures/iCloud" },
		});
	});
});

describe("a run", () => {
	it("writes each part into its own folder, as the login user with the group neo-stacks, and keeps the job folder private", async () => {
		await icloud.connect({ ...account, drive, photos });
		const view = await run();
		expect(view.state).toBe("succeeded");
		expect(
			readFileSync(home("iCloud Drive", "Documents", "note.txt"), "utf8"),
		).toBe("mock");
		expect(existsSync(home("iCloud Drive", "Drive"))).toBe(false);
		expect(
			existsSync(nas("Pictures", "iCloud", "2026", "12", "picture.jpg")),
		).toBe(true);
		for (const root of [home("iCloud Drive"), nas("Pictures", "iCloud")])
			expect(readFileSync(join(root, ".neo", "account"), "utf8")).toMatch(/^"/);
		const spec = specs.find((s) => s.mounts.some((m) => m.target === "/drive"));
		expect(spec?.mounts.map((m) => m.target).sort()).toEqual([
			"/drive",
			"/job",
			"/photos",
		]);
		expect(spec?.user).toBe("1000:1001");
		expect(spec?.groupAdd).toEqual([String(process.getgid?.())]);
		// the folders the container writes are exactly the two chosen, nothing wider
		expect(
			spec?.mounts.filter((m) => m.target !== "/job").map((m) => m.source),
		).toEqual([home("iCloud Drive"), nas("Pictures", "iCloud")]);
		// the work folder is shared with the group, and nothing in it is readable by anybody else
		expect(seen.length).toBeGreaterThan(1);
		expect(seen.some((s) => s.mode === 0o2770)).toBe(true);
		expect(seen.filter((s) => s.world)).toEqual([]);
		// a second run goes on without a code, and both parts are known to exist
		const again = await items.runNow(ICLOUD_ITEM_ID);
		expect((await ended(again.jobId)).state).toBe("succeeded");
	});

	it("never lets a job unit write the home folder: only the share's mount is a writable root", async () => {
		await icloud.connect({ ...account, drive, photos });
		const { jobId } = await items.runNow(ICLOUD_ITEM_ID);
		const params = jobs.activeParams("icloud.sync")[0]?.params as Record<
			string,
			unknown
		>;
		expect(params).toMatchObject({
			drive: { path: home("iCloud Drive"), root: null },
			photos: { root: join(base, "mnt", "nas") },
			user: "1000:1001",
		});
		expect(params.path).toBeUndefined();
		await until(async () => (await icloud.view()).active?.code);
		await icloud.verifyCode(jobId, "123456");
		await ended(jobId);
	});

	it("keeps the verification code readable by the group for the login user's worker, and to neo alone otherwise", async () => {
		await icloud.connect({ ...account, drive, photos });
		await run();
		// the worker is the login user, a member of the group of the work folder
		expect(codeMode).toBe(0o640);
		icloud.disconnect();
		codeMode = undefined;
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		await run();
		// neo is the worker: as before, nobody else reads the code
		expect(codeMode).toBe(0o600);
	});

	it("runs and tests a share-only account without the file helper, but needs it for a folder that is the login user's", async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		homeDown = true;
		await run();
		const spec = specs.find((s) =>
			s.mounts.some((m) => m.target === "/photos"),
		);
		expect(spec?.user).toBe(userOfProcess());
		// the sign-in of the first run is kept: no code is asked for
		const { jobId } = await icloud.test();
		expect((await ended(jobId)).state).toBe("succeeded");
		// with a folder in the home folder, the ids are needed: it does not start
		await icloud.disconnect();
		homeDown = false;
		await icloud.connect({ ...account, drive, photos });
		homeDown = true;
		await expect(items.runNow(ICLOUD_ITEM_ID)).rejects.toThrow();
	});

	it("is neo that writes when every folder is on a share other than the Home share", async () => {
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		await run();
		const spec = specs.find((s) =>
			s.mounts.some((m) => m.target === "/photos"),
		);
		expect(spec?.user).toBe(userOfProcess());
		expect(spec?.groupAdd ?? []).toEqual([]);
		expect(seen.filter((s) => s.mode === 0o2770)).toEqual([]);
	});

	it("is the login user for a folder on the Home share", async () => {
		layout = { ...EMPTY_STORAGE_LAYOUT, homeShare: "nas" };
		await icloud.connect({
			...account,
			content: { ...content, drive: false },
			photos,
		});
		await run();
		const spec = specs.find((s) =>
			s.mounts.some((m) => m.target === "/photos"),
		);
		expect(spec?.user).toBe("1000:1001");
		expect(spec?.groupAdd).toEqual([String(process.getgid?.())]);
	});

	it("does not start, nor sign in, when the disk of the folder in the home folder is below what neod keeps free", async () => {
		await icloud.connect({ ...account, drive, photos });
		free = { total: 1000 * GiB, free: 5 * GiB };
		await expect(items.runNow(ICLOUD_ITEM_ID)).rejects.toThrow(
			/not enough free space/i,
		);
		expect(specs).toEqual([]);
		// the other folder being full is no concern of this one: Photos on a share are not looked at here
		free = { total: 1000 * GiB, free: 900 * GiB };
		await run();
		expect(specs.length).toBeGreaterThan(0);
	});

	it("stops when the share is gone in the middle: it was mounted at the start, it is not at the job", async () => {
		await icloud.connect({ ...account, drive, photos });
		const { jobId } = await items.runNow(ICLOUD_ITEM_ID);
		rmSync(nas("Pictures", "iCloud"), { recursive: true });
		const view = await ended(jobId);
		expect(view.state).toBe("failed");
		expect(
			specs.filter((s) => s.mounts.some((m) => m.target === "/drive")),
		).toEqual([]);
	});

	it("leaves an account that keeps one folder exactly as it was: /archive, neo, and the same stored row", async () => {
		await icloud.createFolder({ share: null, folder: "me" });
		await icloud.connect({
			...account,
			destination: { share: null, folder: "me" },
		});
		expect(storedConfig()).toEqual({
			email: "me@example.com",
			destination: { share: null, folder: "me" },
			content,
			immich: null,
		});
		const view = await run();
		expect(view.state).toBe("succeeded");
		const spec = specs.find((s) =>
			s.mounts.some((m) => m.target === "/archive"),
		);
		expect(spec?.mounts.map((m) => m.target).sort()).toEqual([
			"/archive",
			"/job",
		]);
		expect(spec?.user).toBe(userOfProcess());
		expect(spec?.groupAdd ?? []).toEqual([]);
		expect(
			existsSync(join(base, "local", "me", "Drive", "Documents", "note.txt")),
		).toBe(true);
		expect(existsSync(join(base, "local", "me", ".neo-account"))).toBe(true);
		expect((await icloud.view()).account).toMatchObject({
			legacy: { share: null, folder: "me" },
			drive: null,
			photos: null,
		});
		// it cannot be turned into separate folders by an update: Move does that
		await expect(
			icloud.update({ content, immich: null, drive, photos }),
		).rejects.toThrow(/Move/);
	});
});

describe("changing the folders of an account that has them", () => {
	it("checks a new folder and starts that part over; the other part is kept", async () => {
		await icloud.connect({ ...account, drive, photos });
		await run();
		await icloud.update({
			content,
			immich: null,
			drive: { ...drive, folder: "iCloud Drive 2" },
			photos,
		});
		expect(existsSync(home("iCloud Drive 2"))).toBe(true);
		expect((await icloud.view()).account?.drive?.target.folder).toBe(
			"iCloud Drive 2",
		);
		await expect(
			icloud.update({
				content,
				immich: null,
				destination: { share: null, folder: "x" },
			}),
		).rejects.toThrow(/folder for Drive and one for Photos/);
	});
});

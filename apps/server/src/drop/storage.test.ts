import { execFileSync } from "node:child_process";
import {
	existsSync,
	lutimesSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_DROP_SETTINGS,
	type DropSettings,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { dropItem, dropUpload } from "../db/schema.js";
import { readZip } from "../files/zip-test-support.js";
import { DropError } from "./errors.js";
import { DropStorage } from "./storage.js";

// Hooks into the file system calls, which the file server (running in this process) makes: a swap between two of its calls.
const exdev = vi.hoisted(() => ({
	/** Runs once, right after the next `readdir` has listed its folder (a commit landing between the listing and the delete). */
	afterReaddir: undefined as undefined | (() => void),
	/** Runs once, right before the next `rm` (another machine swapping a folder after neo's checks). */
	beforeRm: undefined as undefined | (() => void),
}));
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		readdir: async (...args: unknown[]) => {
			const listed = await (
				actual.readdir as (...a: unknown[]) => Promise<unknown>
			)(...args);
			const hook = exdev.afterReaddir;
			exdev.afterReaddir = undefined;
			hook?.();
			return listed;
		},
		rm: async (...args: Parameters<typeof actual.rm>) => {
			const hook = exdev.beforeRm;
			exdev.beforeRm = undefined;
			hook?.();
			return actual.rm(...args);
		},
	};
});

const GIB = 1024 ** 3;
let dir: string;
let db: Db;
let settings: DropSettings;
let nas: {
	ensureMounted: ReturnType<typeof vi.fn>;
	pathOf: ReturnType<typeof vi.fn>;
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-drop-storage-"));
	db = openDb(":memory:");
	runMigrations(db);
	settings = structuredClone(DEFAULT_DROP_SETTINGS);
	nas = {
		ensureMounted: vi.fn(async () => {}),
		pathOf: vi.fn((share: string, sub = "") => join(dir, "nas", share, sub)),
	};
});
const made: DropStorage[] = [];
afterEach(async () => {
	await Promise.all(made.splice(0).map((s) => s.close()));
	db.$client.close();
	rmSync(dir, { recursive: true, force: true });
});

const make = (extra: { stateLockConf?: string } = {}) => {
	const storage = new DropStorage({
		db,
		settings: () => settings,
		storage: nas as never,
		localRoot: join(dir, "local"),
		stagingRoot: join(dir, "staging"),
		stateRoot: dir,
		stateLockConf: extra.stateLockConf ?? join(dir, "no-such-lock.conf"),
		clock: () => 1000,
	});
	made.push(storage);
	return storage;
};

const addItem = (id: string, size: number, deletedAt: number | null = null) =>
	db
		.insert(dropItem)
		.values({
			id,
			kind: "file",
			name: id,
			size,
			originBy: "owner",
			createdAt: 1,
			deletedAt,
		})
		.run();

const addUpload = (id: string, declared: number, committedAt?: number) =>
	db
		.insert(dropUpload)
		.values({
			id,
			owner: "owner",
			kind: "file",
			name: id,
			declaredSize: declared,
			received: 0,
			stagingDir: `/x/${id}`,
			createdAt: 1,
			committedAt: committedAt ?? null,
		})
		.run();

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
	const chunks: Buffer[] = [];
	for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
	return Buffer.concat(chunks);
}

describe("root", () => {
	test("the local root is created with mode 0700", async () => {
		const root = await make().root();
		expect(root).toMatchObject({ path: join(dir, "local"), kind: "local" });
		expect(statSync(root.path).mode & 0o777).toBe(0o700);
	});

	test("local is encrypted only when the state lock config exists", async () => {
		expect((await make().root()).encrypted).toBe(false);
		const lock = join(dir, "state-lock.conf");
		writeFileSync(lock, "x");
		expect((await make({ stateLockConf: lock }).root()).encrypted).toBe(true);
	});

	test("a NAS root mounts the share first, uses its path and is never encrypted", async () => {
		settings.target = { kind: "nas", share: "media", subdir: "drop/files" };
		mkdirSync(join(dir, "nas", "media"), { recursive: true });
		const root = await make().root();
		expect(nas.ensureMounted).toHaveBeenCalledWith("media");
		expect(nas.pathOf).toHaveBeenCalledWith("media", "drop/files");
		expect(root).toEqual({
			path: join(realpathSync(dir), "nas", "media", "drop/files"),
			encrypted: false,
			kind: "nas",
		});
		expect(statSync(root.path).isDirectory()).toBe(true);
	});

	test("a local root outside the state folder is not encrypted even with a state lock", async () => {
		const lock = join(dir, "state-lock.conf");
		writeFileSync(lock, "x");
		const outside = new DropStorage({
			db,
			settings: () => settings,
			storage: nas as never,
			localRoot: join(dir, "local"),
			stagingRoot: join(dir, "staging"),
			stateRoot: join(dir, "elsewhere"),
			stateLockConf: lock,
			clock: () => 1000,
		});
		made.push(outside);
		expect((await outside.root()).encrypted).toBe(false);
	});

	test("a NAS share that does not answer is UNAVAILABLE and nothing is created", async () => {
		settings.target = { kind: "nas", share: "media", subdir: "" };
		nas.ensureMounted.mockRejectedValue(
			new NeoError("UNAVAILABLE", "The NAS share media is not mounted"),
		);
		await expect(make().root()).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(existsSync(join(dir, "nas"))).toBe(false);
	});
});

describe("quota", () => {
	test("counts items that are not deleted and the declared size of open uploads", async () => {
		const storage = make();
		settings.quotaBytes = 10 * GIB;
		addItem("a", 100);
		addItem("b", 50, 5);
		addUpload("u1", 1000);
		addUpload("u2", 7000, 9);
		expect(await storage.usage()).toEqual({
			usedBytes: 1100,
			quotaBytes: 10 * GIB,
		});
	});

	test("an owner write that fits is allowed, one past the quota is refused with a quota reason", async () => {
		const storage = make();
		settings.quotaBytes = GIB;
		addItem("a", GIB - 100);
		storage.assertRoom(100, "owner");
		const error = (() => {
			try {
				storage.assertRoom(101, "owner");
			} catch (e) {
				return e as DropError;
			}
		})();
		expect(error).toBeInstanceOf(DropError);
		expect(error?.reason).toBe("quota");
	});

	test("an open upload counts against the quota of the next one", async () => {
		const storage = make();
		settings.quotaBytes = GIB;
		addUpload("u1", GIB - 10);
		expect(() => storage.assertRoom(11, "owner")).toThrow(
			expect.objectContaining({ reason: "quota" }),
		);
		storage.assertRoom(10, "owner");
	});

	test("guests are refused once less than 10 % of the quota would stay free", async () => {
		const storage = make();
		settings.quotaBytes = GIB;
		const tenth = Math.ceil(GIB / 10);
		addItem("a", GIB - tenth - 1000);
		storage.assertRoom(1000, "guest");
		expect(() => storage.assertRoom(1001, "guest")).toThrow(
			expect.objectContaining({ reason: "quota" }),
		);
		// The owner may still use the reserve.
		storage.assertRoom(1001, "owner");
	});
});

describe("files", () => {
	let storage: DropStorage;
	let root: string;
	beforeEach(async () => {
		storage = make();
		root = (await storage.root()).path;
	});

	test("openRead reads a regular file", async () => {
		mkdirSync(join(root, "items", "x"), { recursive: true });
		writeFileSync(join(root, "items", "x", "a.txt"), "hello");
		const { stream, size } = await storage.openRead("items/x/a.txt");
		expect(size).toBe(5);
		expect((await readAll(stream)).toString()).toBe("hello");
	});

	test("openRead refuses ../ and absolute paths", async () => {
		writeFileSync(join(dir, "secret.txt"), "s");
		for (const bad of [
			"../secret.txt",
			"items/../../secret.txt",
			"/etc/passwd",
			"",
		]) {
			await expect(storage.openRead(bad)).rejects.toMatchObject({
				reason: "forbidden",
			});
		}
	});

	test("openRead refuses a symlink that points outside, a symlinked file and a symlinked folder", async () => {
		writeFileSync(join(dir, "secret.txt"), "s");
		mkdirSync(join(dir, "outside"));
		writeFileSync(join(dir, "outside", "f.txt"), "f");
		mkdirSync(join(root, "items"), { recursive: true });
		symlinkSync(join(dir, "secret.txt"), join(root, "items", "link.txt"));
		writeFileSync(join(root, "items", "real.txt"), "r");
		symlinkSync(
			join(root, "items", "real.txt"),
			join(root, "items", "inside.txt"),
		);
		symlinkSync(join(dir, "outside"), join(root, "items", "dirlink"));
		for (const bad of [
			"items/link.txt",
			"items/inside.txt",
			"items/dirlink/f.txt",
		]) {
			await expect(storage.openRead(bad)).rejects.toMatchObject({
				reason: "forbidden",
			});
		}
	});

	test("openRead of a folder or a missing file is refused", async () => {
		mkdirSync(join(root, "items", "d"), { recursive: true });
		await expect(storage.openRead("items/d")).rejects.toMatchObject({
			reason: "forbidden",
		});
		await expect(storage.openRead("items/nope")).rejects.toMatchObject({
			reason: "not-found",
		});
	});

	test("commitInto copies a staged file under the root, creates the folders and leaves the staged copy", async () => {
		const staging = await storage.stagingDir("up1");
		expect(statSync(staging).mode & 0o777).toBe(0o700);
		writeFileSync(join(staging, "data"), "bytes");
		await storage.commitInto(join(staging, "data"), "items/i1/name.txt");
		expect(readFileSync(join(root, "items/i1/name.txt"), "utf8")).toBe("bytes");
		expect(existsSync(join(staging, "data"))).toBe(true);
	});

	test("commitInto refuses a source outside .staging, an escaping target and an existing target", async () => {
		writeFileSync(join(dir, "x"), "x");
		await expect(
			storage.commitInto(join(dir, "x"), "items/a"),
		).rejects.toMatchObject({
			reason: "forbidden",
		});
		const staging = await storage.stagingDir("up2");
		writeFileSync(join(staging, "d"), "d");
		await expect(
			storage.commitInto(join(staging, "d"), "../escape"),
		).rejects.toMatchObject({ reason: "forbidden" });
		mkdirSync(join(root, "items"), { recursive: true });
		writeFileSync(join(root, "items", "there"), "t");
		await expect(
			storage.commitInto(join(staging, "d"), "items/there"),
		).rejects.toMatchObject({ reason: "incomplete" });
		expect(readFileSync(join(root, "items", "there"), "utf8")).toBe("t");
	});

	test("stagingDir refuses an id with a slash", async () => {
		await expect(storage.stagingDir("../x")).rejects.toMatchObject({
			reason: "bad-input",
		});
	});

	test("remove deletes a tree, ignores a missing path and never removes the root or follows a link", async () => {
		mkdirSync(join(root, "items", "i", "sub"), { recursive: true });
		writeFileSync(join(root, "items", "i", "sub", "f"), "f");
		await storage.remove("items/i");
		expect(existsSync(join(root, "items", "i"))).toBe(false);
		await storage.remove("items/i");
		await expect(storage.remove("..")).rejects.toMatchObject({
			reason: "forbidden",
		});

		mkdirSync(join(dir, "outside"));
		writeFileSync(join(dir, "outside", "keep.txt"), "k");
		symlinkSync(join(dir, "outside"), join(root, "items", "dirlink"));
		await expect(
			storage.remove("items/dirlink/keep.txt"),
		).rejects.toMatchObject({
			reason: "forbidden",
		});
		expect(existsSync(join(dir, "outside", "keep.txt"))).toBe(true);
		// Removing the link itself removes the link only.
		await storage.remove("items/dirlink");
		expect(existsSync(join(dir, "outside", "keep.txt"))).toBe(true);
	});

	test("zipStream has only regular files and folders, skips a symlink and a FIFO, and the size is exact", async () => {
		const folder = join(root, "items", "f1");
		mkdirSync(join(folder, "sub", "deep"), { recursive: true });
		writeFileSync(join(folder, "a.txt"), "alpha");
		writeFileSync(join(folder, "sub", "b.txt"), "bravo!");
		writeFileSync(join(folder, "sub", "deep", "c.bin"), Buffer.from([1, 2, 3]));
		writeFileSync(join(dir, "secret.txt"), "TOP SECRET");
		symlinkSync(join(dir, "secret.txt"), join(folder, "link.txt"));
		symlinkSync(join(dir, "outside-nowhere"), join(folder, "dangling"));
		execFileSync("mkfifo", [join(folder, "pipe")]);

		const zip = await storage.zipStream("items/f1", "My folder");
		expect(zip.skipped).toBe(3);
		const bytes = await readAll(zip.stream);
		expect(bytes.length).toBe(zip.size);
		const entries = readZip(bytes);
		expect(entries.map((e) => e.name)).toEqual([
			"My folder/",
			"My folder/a.txt",
			"My folder/sub/",
			"My folder/sub/b.txt",
			"My folder/sub/deep/",
			"My folder/sub/deep/c.bin",
		]);
		const byName = new Map(entries.map((e) => [e.name, e]));
		expect(byName.get("My folder/a.txt")?.data.toString()).toBe("alpha");
		expect(byName.get("My folder/sub/b.txt")?.data.toString()).toBe("bravo!");
		expect(bytes.includes(Buffer.from("TOP SECRET"))).toBe(false);
	});

	test("zipStream without a top name, of an empty folder, and of a missing or non-folder path", async () => {
		mkdirSync(join(root, "items", "empty"), { recursive: true });
		const zip = await storage.zipStream("items/empty");
		expect(readZip(await readAll(zip.stream))).toEqual([]);
		await expect(storage.zipStream("items/nope")).rejects.toMatchObject({
			reason: "not-found",
		});
		writeFileSync(join(root, "items", "file"), "x");
		await expect(storage.zipStream("items/file")).rejects.toMatchObject({
			reason: "forbidden",
		});
	});
});

describe("a NAS target", () => {
	let storage: DropStorage;
	let share: string;
	const useNas = (subdir = "drop") => {
		settings.target = { kind: "nas", share: "media", subdir };
	};
	beforeEach(() => {
		share = join(dir, "nas", "media");
		mkdirSync(share, { recursive: true });
		useNas();
		storage = make();
	});

	test("a subfolder that is a symlink out of the share is refused, and nothing is written there", async () => {
		const outside = join(dir, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(share, "drop"));
		await expect(storage.root()).rejects.toMatchObject({ reason: "forbidden" });
		expect(readdirSync(outside)).toEqual([]);
	});

	test("a symlink to another folder of the same share is refused as well (the root is the folder, not a link)", async () => {
		mkdirSync(join(share, "real"));
		symlinkSync(join(share, "real"), join(share, "drop"));
		await expect(storage.root()).rejects.toMatchObject({ reason: "forbidden" });
	});

	test("a symlink in the middle of the subfolder is refused", async () => {
		const outside = join(dir, "outside");
		mkdirSync(outside);
		symlinkSync(outside, join(share, "a"));
		useNas("a/b");
		await expect(storage.root()).rejects.toMatchObject({ reason: "forbidden" });
		expect(readdirSync(outside)).toEqual([]);
	});

	test("an upload is staged on local disk: the share sees nothing until the commit", async () => {
		await storage.root();
		const staged = await storage.stagingDir("up1");
		expect(staged.startsWith(realpathSync(join(dir, "staging")))).toBe(true);
		writeFileSync(join(staged, "a.txt"), "hello");
		expect(readdirSync(join(share, "drop"))).toEqual([]);

		await storage.commitInto(staged, "items/one");
		expect(
			readFileSync(join(share, "drop", "items", "one", "a.txt"), "utf8"),
		).toBe("hello");
		expect(readdirSync(join(share, "drop"))).toEqual(["items"]);
		// A copy: the staged files stay until the caller has the item's row.
		expect(existsSync(staged)).toBe(true);
	});

	test("copying a staged upload onto the share creates 0600 files and keeps the staged copy (the caller removes it once the row exists)", async () => {
		const staged = await storage.stagingDir("up2");
		mkdirSync(join(staged, "sub"));
		writeFileSync(join(staged, "a.txt"), "alpha");
		writeFileSync(join(staged, "sub", "b.txt"), "beta");
		await storage.commitInto(staged, "items/two");
		const target = join(share, "drop", "items", "two");
		expect(readFileSync(join(target, "a.txt"), "utf8")).toBe("alpha");
		expect(readFileSync(join(target, "sub", "b.txt"), "utf8")).toBe("beta");
		expect(statSync(join(target, "a.txt")).mode & 0o777).toBe(0o600);
		expect(readFileSync(join(staged, "a.txt"), "utf8")).toBe("alpha");
	});

	test("a link planted as items/ is not followed by the commit", async () => {
		const outside = join(dir, "outside");
		mkdirSync(outside);
		mkdirSync(join(share, "drop"));
		symlinkSync(outside, join(share, "drop", "items"));
		const staged = await storage.stagingDir("up3");
		writeFileSync(join(staged, "a.txt"), "hello");
		await expect(
			storage.commitInto(staged, "items/three"),
		).rejects.toMatchObject({ reason: "forbidden" });
		expect(readdirSync(outside)).toEqual([]);
		expect(existsSync(join(staged, "a.txt"))).toBe(true);
	});

	test("a link planted where the item goes is not written through", async () => {
		const victim = join(dir, "victim");
		mkdirSync(victim);
		mkdirSync(join(share, "drop", "items"), { recursive: true });
		symlinkSync(victim, join(share, "drop", "items", "four"));
		const staged = await storage.stagingDir("up4");
		writeFileSync(join(staged, "a.txt"), "hello");
		await expect(
			storage.commitInto(staged, "items/four"),
		).rejects.toMatchObject({ reason: "incomplete" });
		await expect(
			storage.commitInto(staged, "items/four"),
		).rejects.toMatchObject({ reason: "incomplete" });
		expect(readdirSync(victim)).toEqual([]);
	});

	test("a link planted below the item (on a copy) is not followed and the partial copy is removed", async () => {
		const victim = join(dir, "victim.txt");
		writeFileSync(victim, "do not touch");
		const staged = await storage.stagingDir("up5");
		// a staged tree that holds a link: it is left out of the copy, never followed
		writeFileSync(join(staged, "a.txt"), "hello");
		symlinkSync(victim, join(staged, "evil"));
		await storage.commitInto(staged, "items/five");
		const target = join(share, "drop", "items", "five");
		expect(readdirSync(target)).toEqual(["a.txt"]);
		expect(readFileSync(victim, "utf8")).toBe("do not touch");
	});

	test("reading never goes through a link on the share", async () => {
		const secret = join(dir, "secret.txt");
		writeFileSync(secret, "s");
		const root = (await storage.root()).path;
		mkdirSync(join(root, "items"), { recursive: true });
		symlinkSync(secret, join(root, "items", "leak"));
		await expect(storage.openRead("items/leak")).rejects.toMatchObject({
			reason: "forbidden",
		});
	});
});

describe("the orphan sweep of the item folders", () => {
	const NEVER = () => false;
	let storage: DropStorage;
	let root: string;
	const age = (path: string) => {
		const old = new Date(Date.now() - 5 * 3_600_000);
		utimesSync(path, old, old);
	};
	const cutoff = () => Date.now() - 3_600_000;
	beforeEach(async () => {
		storage = make();
		root = (await storage.root()).path;
	});

	test("removes an old folder nothing knows, and keeps a young one and a known one", async () => {
		for (const id of ["orphan", "young", "known"]) {
			mkdirSync(join(root, "items", id), { recursive: true });
		}
		age(join(root, "items", "orphan"));
		age(join(root, "items", "known"));
		const removed = await storage.sweepItems((id) => id === "known", cutoff());
		expect(removed).toEqual({ removed: 1, unknown: 0 });
		expect(readdirSync(join(root, "items")).sort()).toEqual(["known", "young"]);
	});

	test("an items folder that is a link out of the root is refused: nothing outside is read or removed", async () => {
		const outside = join(dir, "outside");
		for (const name of ["neo.db", "vm1", "backups"]) {
			mkdirSync(join(outside, name), { recursive: true });
			age(join(outside, name));
		}
		symlinkSync(outside, join(root, "items"));
		await expect(storage.sweepItems(NEVER, cutoff())).rejects.toMatchObject({
			reason: "forbidden",
		});
		expect(readdirSync(outside).sort()).toEqual(["backups", "neo.db", "vm1"]);
	});

	test("an items folder that is a file is refused as well", async () => {
		writeFileSync(join(root, "items"), "x");
		await expect(storage.sweepItems(NEVER, cutoff())).rejects.toMatchObject({
			reason: "forbidden",
		});
	});

	test("an item folder that is a link: the link goes, what it pointed at stays", async () => {
		const outside = join(dir, "outside");
		mkdirSync(join(outside, "precious"), { recursive: true });
		writeFileSync(join(outside, "precious", "file"), "keep me");
		age(join(outside, "precious"));
		age(outside);
		mkdirSync(join(root, "items"), { recursive: true });
		symlinkSync(outside, join(root, "items", "evil"));
		const link = join(root, "items", "evil");
		const old = new Date(Date.now() - 5 * 3_600_000);
		lutimesSync(link, old, old);
		await storage.sweepItems(NEVER, cutoff());
		expect(existsSync(link)).toBe(false);
		expect(readFileSync(join(outside, "precious", "file"), "utf8")).toBe(
			"keep me",
		);
	});

	test("names neod never makes are left alone", async () => {
		mkdirSync(join(root, "items", "has space"), { recursive: true });
		age(join(root, "items", "has space"));
		expect(await storage.sweepItems(NEVER, cutoff())).toEqual({
			removed: 0,
			unknown: 0,
		});
		expect(existsSync(join(root, "items", "has space"))).toBe(true);
	});

	test("an item that is committed after the folder listing is not removed (it is asked per folder, after the listing)", async () => {
		mkdirSync(join(root, "items", "late"), { recursive: true });
		age(join(root, "items", "late"));
		const rows = new Set<string>();
		// the commit's row appears right after the listing was made
		exdev.afterReaddir = () => rows.add("late");
		const removed = await storage.sweepItems((id) => rows.has(id), cutoff());
		expect(removed).toEqual({ removed: 0, unknown: 0 });
		expect(existsSync(join(root, "items", "late"))).toBe(true);
	});
});

describe("the item folders on a NAS target (other machines write there)", () => {
	const NEVER = () => false;
	const RECORDED = "Q2xlYW5VcFJlY29yZGVk";
	let storage: DropStorage;
	let root: string;
	/** Stands for /var/lib/neo: what a swapped link would lead a delete to. */
	let outside: string;
	const age = (path: string) => {
		const old = new Date(Date.now() - 5 * 24 * 3_600_000);
		utimesSync(path, old, old);
	};
	const cutoff = () => Date.now() - 3_600_000;
	beforeEach(async () => {
		mkdirSync(join(dir, "nas", "media"), { recursive: true });
		settings.target = { kind: "nas", share: "media", subdir: "drop" };
		storage = make();
		root = (await storage.root()).path;
		outside = join(dir, "state");
		for (const name of ["machines", "backups"]) {
			mkdirSync(join(outside, name), { recursive: true });
			writeFileSync(join(outside, name, "disk.img"), "precious");
			age(join(outside, name));
		}
	});
	const outsideIntact = () => {
		expect(readdirSync(outside).sort()).toEqual(["backups", "machines"]);
		expect(readFileSync(join(outside, "machines", "disk.img"), "utf8")).toBe(
			"precious",
		);
	};

	test("an old folder neod has no record of is counted and left alone", async () => {
		for (const name of ["machines", "backups", "plantedLongAgo"]) {
			mkdirSync(join(root, "items", name), { recursive: true });
			age(join(root, "items", name));
		}
		mkdirSync(join(root, "items", "known"));
		age(join(root, "items", "known"));
		expect(await storage.sweepItems((id) => id === "known", cutoff())).toEqual({
			removed: 0,
			unknown: 3,
		});
		expect(readdirSync(join(root, "items")).sort()).toEqual([
			"backups",
			"known",
			"machines",
			"plantedLongAgo",
		]);
	});

	test("the walk deletes nothing even when items is swapped for a link to neod's state after the listing", async () => {
		for (const name of ["machines", "backups"]) {
			mkdirSync(join(root, "items", name), { recursive: true });
			age(join(root, "items", name));
		}
		exdev.afterReaddir = () => {
			renameSync(join(root, "items"), join(root, "items-away"));
			symlinkSync(outside, join(root, "items"));
		};
		const counted = await storage.sweepItems(NEVER, cutoff());
		expect(counted.removed).toBe(0);
		outsideIntact();
	});

	test("a recorded folder is removed by its id; a missing one is reported as not there", async () => {
		mkdirSync(join(root, "items", RECORDED, "sub"), { recursive: true });
		writeFileSync(join(root, "items", RECORDED, "sub", "half.bin"), "x");
		expect(await storage.removeItemFolder(RECORDED)).toBe(true);
		expect(existsSync(join(root, "items", RECORDED))).toBe(false);
		expect(await storage.removeItemFolder(RECORDED)).toBe(false);
		await expect(storage.removeItemFolder("../state")).rejects.toMatchObject({
			reason: "bad-input",
		});
	});

	test("a recorded delete raced by a swap of items for a link cannot reach anything outside the root", async () => {
		for (const name of ["machines", "backups"]) {
			mkdirSync(join(root, "items", name), { recursive: true });
			age(join(root, "items", name));
		}
		mkdirSync(join(root, "items", RECORDED));
		// The worst moment: every check has passed, then items becomes a link to neo's state right before the delete.
		exdev.beforeRm = () => {
			renameSync(join(root, "items"), join(root, "items-away"));
			symlinkSync(outside, join(root, "items"));
		};
		await storage.removeItemFolder(RECORDED);
		// The delete looked for the random recorded id over there, where nothing has it.
		outsideIntact();
		expect(readdirSync(join(root, "items-away")).sort()).toEqual([
			RECORDED,
			"backups",
			"machines",
		]);
	});
});

describe("staging space", () => {
	const withFree = (free: number) => {
		const storage = new DropStorage({
			db,
			settings: () => settings,
			storage: nas as never,
			localRoot: join(dir, "local"),
			stagingRoot: join(dir, "staging"),
			stateRoot: dir,
			freeBytes: async () => free,
			clock: () => 1000,
		});
		made.push(storage);
		return storage;
	};

	test("an upload needs its size plus 2 GiB free on the staging disk", async () => {
		const storage = withFree(5 * GIB);
		await storage.assertStagingSpace(3 * GIB);
		await expect(storage.assertStagingSpace(3 * GIB + 1)).rejects.toMatchObject(
			{
				reason: "quota",
				message: expect.stringContaining("free disk space"),
			},
		);
	});

	test("what the other open uploads have still to write counts as taken", async () => {
		const storage = withFree(10 * GIB);
		// 6 GiB declared, 1 GiB of it already on the disk (so already off the free space): 5 GiB are still promised
		addUpload("other", 6 * GIB);
		db.update(dropUpload).set({ received: GIB }).run();
		// a committed one promises nothing
		addUpload("done", 50 * GIB, 5);
		await storage.assertStagingSpace(3 * GIB);
		await expect(storage.assertStagingSpace(3 * GIB + 1)).rejects.toMatchObject(
			{ reason: "quota" },
		);
	});

	describe("with the Drop folder on a data disk", () => {
		/** 100 GiB free on the system disk, `onDisk` on the data disk. */
		const withDisk = (onDisk: { free: number }) => {
			const mount = join(dir, "disk1");
			const folder = join(mount, "neod", "drop");
			mkdirSync(folder, { recursive: true });
			settings = {
				...settings,
				target: { kind: "disk", disk: "disk1", diskId: "a".repeat(32) },
			};
			const storage = new DropStorage({
				db,
				settings: () => settings,
				storage: nas as never,
				disks: {
					ready: async () => ({
						name: "Photos",
						mount,
						folder,
						encrypted: true,
						since: "1",
					}),
				},
				localRoot: join(dir, "local"),
				stagingRoot: join(dir, "staging"),
				stateRoot: dir,
				freeBytes: async (path) => (path === folder ? onDisk.free : 100 * GIB),
				clock: () => 1000,
			});
			made.push(storage);
			return storage;
		};

		test("an upload needs its size plus 2 GiB there too, and the sentence names no disk", async () => {
			const storage = withDisk({ free: 5 * GIB });
			await storage.assertStagingSpace(3 * GIB);
			await expect(
				storage.assertStagingSpace(3 * GIB + 1),
			).rejects.toMatchObject({
				reason: "quota",
				message: "There is not enough room left in Drop",
			});
		});

		test("all of the other open uploads is still to be copied there, also what has arrived", async () => {
			const storage = withDisk({ free: 10 * GIB });
			addUpload("other", 6 * GIB);
			db.update(dropUpload)
				.set({ received: 6 * GIB })
				.run();
			await storage.assertStagingSpace(2 * GIB);
			await expect(
				storage.assertStagingSpace(2 * GIB + 1),
			).rejects.toMatchObject({ reason: "quota" });
		});

		test("asked again before the copy, when something else has filled the disk", async () => {
			const disk = { free: 10 * GIB };
			const storage = withDisk(disk);
			addUpload("mine", 6 * GIB);
			await storage.assertDiskSpace();
			disk.free = 7 * GIB;
			await expect(storage.assertDiskSpace()).rejects.toMatchObject({
				reason: "quota",
			});
		});
	});

	test("a folder on the system disk or a share is asked for nothing more", async () => {
		await withFree(0).assertDiskSpace(5 * GIB);
	});

	test("the default looks at the real disk", async () => {
		await make().assertStagingSpace(1);
		await expect(make().assertStagingSpace(2 ** 60)).rejects.toMatchObject({
			reason: "quota",
		});
	});
});

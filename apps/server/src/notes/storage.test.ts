import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { setting } from "../db/schema.js";
import { fakeNas } from "../stacks/nas-test-support.js";
import {
	chooseNotesShare,
	ensureDirChain,
	ensureDirs,
	freeBytes,
	joinInside,
	NOTES_DIR,
	notesShareUser,
	readNotesStorageSettings,
	resolveNotesRoot,
	rootAnswers,
} from "./storage.js";
import { fakeBind, mountinfoLine } from "./test-support.js";

let dir = "";
let mountRoot = "";
let localDir = "";
let db: ReturnType<typeof openDb>;

/** Where the bound folder of the share "nas" is in these tests (the real one is a fixed path under /var/lib/neo). */
const bindPath = () => join(mountRoot, "nas", NOTES_DIR);
const bind = () => fakeBind(bindPath());

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "neo-notes-storage-"));
	mountRoot = join(dir, "mnt");
	localDir = join(dir, "data", "notes");
	mkdirSync(join(mountRoot, "nas", NOTES_DIR), {
		recursive: true,
		mode: 0o700,
	});
	chmodSync(join(mountRoot, "nas", NOTES_DIR), 0o700);
	db = openDb(":memory:");
	runMigrations(db);
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const setShare = (share: unknown) =>
	db
		.insert(setting)
		.values({ key: "notes.storage", value: { share }, updatedAt: 1 })
		.run();

describe("resolveNotesRoot", () => {
	test("no share chosen: the local directory, with a warning", async () => {
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const got = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
		expect(got.kind).toBe("local");
		expect(got.root).toBe(localDir);
		expect(got.warning).toMatch(/this machine/i);
		expect(got.share).toBeUndefined();
	});

	test("no share chosen and no local directory: unconfigured", async () => {
		const got = await resolveNotesRoot({ db, nas: null, localDir: null });
		expect(got).toEqual({
			kind: "unconfigured",
			warning: expect.stringContaining("not set up"),
		});
		expect(got.root).toBeUndefined();
	});

	test("a mounted share: neo-notes inside the share", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const got = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
		expect(got).toEqual({
			kind: "nas",
			root: bindPath(),
			share: "nas",
		});
	});

	test.each(["unmounted", "failed", "stalled", "missing"] as const)(
		"a chosen share that is %s is down and never a local path",
		async (state) => {
			setShare("nas");
			const nas = fakeNas([{ name: "nas", state }], mountRoot);
			const got = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
			expect(got.kind).toBe("down");
			expect(got.root).toBeUndefined();
			expect(got.share).toBe("nas");
			expect(got.warning).toMatch(/nas/);
		},
	);

	test("a chosen share that no longer exists is down", async () => {
		setShare("gone");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const got = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
		expect(got.kind).toBe("down");
		expect(got.root).toBeUndefined();
	});

	test("a read-only share and a share without the docker purpose are down", async () => {
		setShare("nas");
		const ro = await resolveNotesRoot({
			db,
			nas: fakeNas([{ name: "nas", readOnly: true }], mountRoot),
			localDir,
		});
		expect(ro.kind).toBe("down");
		expect(ro.warning).toMatch(/read-only/);
		const wrong = await resolveNotesRoot({
			db,
			nas: fakeNas([{ name: "nas", purposes: ["iso"] }], mountRoot),
			localDir,
		});
		expect(wrong.kind).toBe("down");
		expect(wrong.root).toBeUndefined();
	});

	test("the bind is what counts: no mount at the path, another share's, another folder or a plain disk is down and asks for a rebind", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const path = bindPath();
		const tables: Record<string, string> = {
			"nothing mounted there": "",
			"an unrelated mount": mountinfoLine("/somewhere/else"),
			"another export": mountinfoLine(
				path,
				"192.168.1.20:/volume1/other/neo-notes",
			),
			"another server": mountinfoLine(path, "10.0.0.9:/volume1/neo/neo-notes"),
			"the whole export, not the neo-notes folder": mountinfoLine(
				path,
				"192.168.1.20:/volume1/neo",
			),
			"a folder of another name": mountinfoLine(
				path,
				"192.168.1.20:/volume1/neo/neo-notes-evil",
			),
			"a subfolder of neo-notes": mountinfoLine(
				path,
				"192.168.1.20:/volume1/neo/neo-notes/sub",
			),
			// the shape this code once assumed and the kernel never prints: root /neo-notes with the export as the source
			"root /neo-notes with the export as source": mountinfoLine(
				path,
				"192.168.1.20:/volume1/neo",
				"/neo-notes",
			),
			"a local disk": mountinfoLine(path, "/dev/sda1/neo-notes", "/", "ext4"),
		};
		for (const [why, table] of Object.entries(tables)) {
			const b = fakeBind(path, table);
			const got = await resolveNotesRoot({ db, nas, localDir, bind: b });
			expect(got.kind, why).toBe("down");
			expect(got.root, why).toBeUndefined();
			expect(got.share).toBe("nas");
			expect(b.requested, why).toBe(1);
		}
	});

	test("the bind of the right share is used; a trailing slash on the export and the last of stacked mounts do not matter", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas", export: "/volume1/neo/" }], mountRoot);
		const path = bindPath();
		const stacked = [
			mountinfoLine(path, "10.0.0.9:/old/neo-notes"),
			mountinfoLine(path, "192.168.1.20:/volume1/neo/neo-notes/"),
		].join("\n");
		const b = fakeBind(path, stacked);
		const got = await resolveNotesRoot({ db, nas, localDir, bind: b });
		expect(got).toEqual({ kind: "nas", root: path, share: "nas" });
		expect(b.requested).toBe(0);
	});

	test("a host without a bind cannot use a share, and a mount table that cannot be read is down", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const none = await resolveNotesRoot({ db, nas, localDir, bind: null });
		expect(none.kind).toBe("down");
		expect(none.warning).toMatch(/cannot keep/);
		const b = fakeBind(bindPath());
		b.mountinfo = async () => {
			throw new Error("EIO");
		};
		expect((await resolveNotesRoot({ db, nas, localDir, bind: b })).kind).toBe(
			"down",
		);
	});

	test("a stored setting that does not validate is down, not local", async () => {
		setShare("../etc");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const got = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
		expect(got.kind).toBe("down");
		expect(got.root).toBeUndefined();
	});

	test("a share list that throws is down", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		nas.list = async () => {
			throw new Error("helper gone");
		};
		const got = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
		expect(got.kind).toBe("down");
		expect(got.root).toBeUndefined();
	});

	test("a share chosen but no storage service at all is down", async () => {
		setShare("nas");
		const got = await resolveNotesRoot({ db, nas: null, localDir });
		expect(got.kind).toBe("down");
	});
});

describe("joinInside", () => {
	test("joins plain segments", () => {
		expect(joinInside("/r", "files", "a.png")).toBe("/r/files/a.png");
	});
	test.each([
		[".."],
		["."],
		[""],
		["/abs"],
		["a/b"],
		["a\\b"],
		["a\0b"],
		["x".repeat(256)],
	])("refuses the segment %j", (segment) => {
		expect(() => joinInside("/r", "files", segment)).toThrow();
	});
});

describe("ensureDirs", () => {
	test("creates files/ and .tmp/ with mode 0700 inside the share", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const resolved = await resolveNotesRoot({
			db,
			nas,
			localDir,
			bind: bind(),
		});
		await ensureDirs(resolved);
		for (const sub of ["", "files", ".tmp"]) {
			const path = join(resolved.root as string, sub);
			expect(statSync(path).isDirectory()).toBe(true);
			expect(statSync(path).mode & 0o777).toBe(0o700);
		}
	});

	test("the local directory is created with its parents", async () => {
		const resolved = await resolveNotesRoot({ db, nas: null, localDir });
		await ensureDirs(resolved);
		expect(statSync(join(localDir, "files")).isDirectory()).toBe(true);
	});

	test("many callers at once on a fresh root all succeed", async () => {
		const resolved = await resolveNotesRoot({ db, nas: null, localDir });
		await Promise.all(Array.from({ length: 8 }, () => ensureDirs(resolved)));
		expect(statSync(join(localDir, "files")).isDirectory()).toBe(true);
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		setShare("nas");
		const onShare = await resolveNotesRoot({ db, nas, localDir, bind: bind() });
		await Promise.all(Array.from({ length: 8 }, () => ensureDirs(onShare)));
		expect(statSync(join(onShare.root as string, ".tmp")).isDirectory()).toBe(
			true,
		);
	});

	test("a share that vanished is not recreated as a local folder", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const resolved = await resolveNotesRoot({
			db,
			nas,
			localDir,
			bind: bind(),
		});
		rmSync(join(mountRoot, "nas"), { recursive: true });
		await expect(ensureDirs(resolved)).rejects.toThrow();
		expect(existsSync(join(mountRoot, "nas"))).toBe(false);
	});

	test("a bound folder that is a link is refused", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const resolved = await resolveNotesRoot({
			db,
			nas,
			localDir,
			bind: bind(),
		});
		rmSync(bindPath(), { recursive: true });
		mkdirSync(join(dir, "elsewhere"));
		symlinkSync(join(dir, "elsewhere"), bindPath());
		await expect(ensureDirs(resolved)).rejects.toThrow();
		expect(existsSync(join(dir, "elsewhere", "files"))).toBe(false);
	});

	test("refuses down and unconfigured", async () => {
		await expect(ensureDirs({ kind: "down" })).rejects.toThrow();
		await expect(ensureDirs({ kind: "unconfigured" })).rejects.toThrow();
	});

	test("a symlink in place of a folder is refused", async () => {
		const resolved = await resolveNotesRoot({ db, nas: null, localDir });
		mkdirSync(localDir, { recursive: true });
		mkdirSync(join(dir, "elsewhere"));
		symlinkSync(join(dir, "elsewhere"), join(localDir, "files"));
		await expect(ensureDirs(resolved)).rejects.toThrow(/link/);
	});

	test("a lstat of the root that is running does not stand in for the directory work (one slot per kind of call)", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const resolved = await resolveNotesRoot({
			db,
			nas,
			localDir,
			bind: bind(),
		});
		// the root check is under way (slow share), and an upload asks for its directories meanwhile
		const checking = rootAnswers(resolved);
		await ensureDirs(resolved);
		await checking;
		expect(statSync(join(resolved.root as string, "files")).isDirectory()).toBe(
			true,
		);
		expect(statSync(join(resolved.root as string, ".tmp")).isDirectory()).toBe(
			true,
		);
	});

	test("an export that refuses the write is said so: not a general failure", async () => {
		setShare("nas");
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		const resolved = await resolveNotesRoot({
			db,
			nas,
			localDir,
			bind: bind(),
		});
		const denied = Object.assign(new Error("denied"), { code: "EACCES" });
		await expect(
			ensureDirs(resolved, async () => {
				throw denied;
			}),
		).rejects.toMatchObject({
			code: "UNAVAILABLE",
			message: expect.stringContaining("does not let neod write"),
		});
	});
});

describe("ensureDirChain", () => {
	test("creates nested folders one level at a time and refuses links", async () => {
		mkdirSync(localDir, { recursive: true });
		const made = await ensureDirChain(localDir, ["a", "b", "c"]);
		expect(made).toBe(join(localDir, "a", "b", "c"));
		expect(statSync(made).mode & 0o777).toBe(0o700);
		mkdirSync(join(dir, "elsewhere"));
		symlinkSync(join(dir, "elsewhere"), join(localDir, "a", "link"));
		await expect(
			ensureDirChain(localDir, ["a", "link", "x"]),
		).rejects.toThrow();
		expect(existsSync(join(dir, "elsewhere", "x"))).toBe(false);
	});
});

describe("freeBytes", () => {
	test("returns the free bytes of an existing folder, null otherwise", async () => {
		expect(await freeBytes(dir)).toBeGreaterThan(0);
		expect(await freeBytes(join(dir, "nope"))).toBeNull();
	});
});

describe("settings", () => {
	test("default is no share", () => {
		expect(readNotesStorageSettings(db)).toEqual({ share: null });
	});

	test("chooseNotesShare stores a usable share and clears with null", async () => {
		const nas = fakeNas([{ name: "nas" }], mountRoot);
		await chooseNotesShare({ db, nas }, "nas", 5);
		expect(readNotesStorageSettings(db)).toEqual({ share: "nas" });
		await chooseNotesShare({ db, nas }, null, 6);
		expect(readNotesStorageSettings(db)).toEqual({ share: null });
	});

	test("chooseNotesShare refuses unknown, read-only and non-docker shares", async () => {
		const nas = fakeNas(
			[
				{ name: "ro", readOnly: true },
				{ name: "iso", purposes: ["iso"] },
			],
			mountRoot,
		);
		await expect(chooseNotesShare({ db, nas }, "zzz", 1)).rejects.toThrow(
			/no NAS share/i,
		);
		await expect(chooseNotesShare({ db, nas }, "ro", 1)).rejects.toThrow(
			/read-only/,
		);
		await expect(chooseNotesShare({ db, nas }, "iso", 1)).rejects.toThrow(
			/Docker/,
		);
		expect(readNotesStorageSettings(db)).toEqual({ share: null });
	});

	test("the in-use check names Notes only for the chosen share", async () => {
		const check = notesShareUser(db);
		expect(await check("nas")).toEqual([]);
		setShare("nas");
		expect((await check("nas"))[0]).toMatch(/Notes/);
		expect(await check("other")).toEqual([]);
	});
});

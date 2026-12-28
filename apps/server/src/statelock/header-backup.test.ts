import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	DATA_HEADER_INFO,
	dataHeader,
	decryptHeader,
	encryptHeader,
	HEADER_FILE,
	type HeaderStore,
	headerBackupName,
	makePrivateDir,
	removeOtherHeaderBackups,
	SYSTEM_HEADER,
	storeHeader,
	wipeFile,
	writeHeaderBackup,
} from "./header-backup.js";

const KEY = Buffer.alloc(32, 7);
const OTHER = Buffer.alloc(32, 9);
const HEADER = Buffer.from("LUKS\xba\xbe-header-bytes-".repeat(100), "binary");

let base: string;
beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), "neo-hdr-"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

describe("the encryption of a header backup", () => {
	test("round-trips with the recovery key, and the file shows nothing of the header", () => {
		const file = encryptHeader(HEADER, KEY);
		expect(decryptHeader(file, KEY).equals(HEADER)).toBe(true);
		expect(file.includes(Buffer.from("-header-bytes-"))).toBe(false);
		expect(file.length).toBe(HEADER.length + 12 + 12 + 16);
		// a fresh nonce each time
		expect(encryptHeader(HEADER, KEY).equals(file)).toBe(false);
	});

	test("a wrong recovery key, a flipped byte, a cut file and a foreign file all fail with words the owner can use", () => {
		const file = encryptHeader(HEADER, KEY);
		expect(() => decryptHeader(file, OTHER)).toThrow(/does not open this file/);
		const flipped = Buffer.from(file);
		flipped[40] = (flipped[40] ?? 0) ^ 1;
		expect(() => decryptHeader(flipped, KEY)).toThrow(
			/does not open this file/,
		);
		expect(() => decryptHeader(file.subarray(0, 30), KEY)).toThrow(
			/not an encrypted/,
		);
		expect(() => decryptHeader(Buffer.from("hello".repeat(20)), KEY)).toThrow(
			/not an encrypted/,
		);
		// the magic is authenticated: another header text cannot be dropped in
		const swapped = Buffer.from(file);
		swapped.write("NEOLUKSHDR2\n", 0, "utf8");
		expect(() => decryptHeader(swapped, KEY)).toThrow();
	});

	test("the key is HKDF-SHA256 of the recovery key with the info `neo-luks-header` (a copy made elsewhere opens)", async () => {
		const { hkdfSync, createDecipheriv } = await import("node:crypto");
		const file = encryptHeader(HEADER, KEY);
		const key = Buffer.from(
			hkdfSync("sha256", KEY, Buffer.alloc(0), "neo-luks-header", 32),
		);
		const nonce = file.subarray(12, 24);
		const sealed = file.subarray(24);
		const d = createDecipheriv("aes-256-gcm", key, nonce);
		d.setAAD(file.subarray(0, 12));
		d.setAuthTag(sealed.subarray(sealed.length - 16));
		expect(
			Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]).equals(
				HEADER,
			),
		).toBe(true);
	});

	test("the name is the date and nothing else", () => {
		const name = headerBackupName(Date.UTC(2026, 10, 27, 9, 5, 3));
		expect(name).toBe("neo-luks-header-20261127-090503.bin.enc");
		expect(HEADER_FILE.test(name)).toBe(true);
	});
});

function fakeStore(dir: string): HeaderStore & {
	removed: string[];
	failOn: Set<string>;
	/** What the share holds after a write is not what was written (a lost write-back). */
	damage: { on: boolean };
} {
	const removed: string[] = [];
	const failOn = new Set<string>();
	const damage = { on: false };
	return {
		where: dir,
		removed,
		failOn,
		damage,
		async write(name, data) {
			writeFileSync(
				join(dir, name),
				damage.on
					? Buffer.concat([data.subarray(0, 40), Buffer.from("x")])
					: data,
			);
		},
		async read(name) {
			return readFileSync(join(dir, name));
		},
		async list() {
			return readdirSync(dir).map((name) => ({
				name,
				size: statSync(join(dir, name)).size,
				at: statSync(join(dir, name)).mtimeMs,
			}));
		},
		async remove(name) {
			if (failOn.has(name)) throw new Error("read-only");
			removed.push(name);
			rmSync(join(dir, name));
		},
	};
}

describe("writing a header backup", () => {
	test("luksHeaderBackup to a private folder, encrypted to the store, and the plain header is gone from the folder", async () => {
		const shareDir = join(base, "share");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(shareDir);
		const calls: string[][] = [];
		let seenDir = "";
		const name = await writeHeaderBackup(
			{
				device: "/dev/disk/by-partuuid/aaaa",
				cryptsetup: async (args) => {
					calls.push(args);
					const out = args[args.indexOf("--header-backup-file") + 1] as string;
					seenDir = join(out, "..");
					expect(statSync(seenDir).mode & 0o777).toBe(0o700);
					writeFileSync(out, HEADER, { mode: 0o600 });
					return 0;
				},
				makePrivateDir: () => makePrivateDir(join(base, "run")),
				store: fakeStore(shareDir),
				now: () => Date.UTC(2026, 10, 27, 9, 5, 3),
			},
			KEY,
		);
		expect(calls).toEqual([
			[
				"luksHeaderBackup",
				"/dev/disk/by-partuuid/aaaa",
				"--header-backup-file",
				expect.stringContaining("/header"),
			],
		]);
		expect(name).toBe("neo-luks-header-20261127-090503.bin.enc");
		expect(
			decryptHeader(readFileSync(join(shareDir, name)), KEY).equals(HEADER),
		).toBe(true);
		// the private folder with the plain header is removed
		expect(() => statSync(seenDir)).toThrow();
		expect(readdirSync(join(base, "run"))).toEqual([]);
	});

	test("the copy is read back from the store and compared with the header before the name is returned", async () => {
		const shareDir = join(base, "share");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(shareDir);
		const store = fakeStore(shareDir);
		const reads: string[] = [];
		const read = store.read;
		store.read = async (name) => {
			reads.push(name);
			return read(name);
		};
		const deps = {
			device: "/dev/x",
			cryptsetup: async (args: string[]) => {
				writeFileSync(
					args[args.indexOf("--header-backup-file") + 1] as string,
					HEADER,
				);
				return 0;
			},
			makePrivateDir: () => makePrivateDir(join(base, "run")),
			store,
			now: () => Date.UTC(2026, 10, 27, 9, 5, 3),
		};
		const name = await writeHeaderBackup(deps, KEY);
		expect(reads).toEqual([name]);
		// a copy that does not read back the same is no backup: refused, and it is not left on the share
		store.damage.on = true;
		await expect(
			writeHeaderBackup(
				{ ...deps, now: () => Date.UTC(2026, 10, 27, 9, 6, 0) },
				KEY,
			),
		).rejects.toThrow(/does not read back/);
		expect(readdirSync(shareDir)).toEqual([name]);
	});

	test("wiping a file overwrites it in place: the same file, the same size, zeros", async () => {
		const file = join(base, "secret");
		writeFileSync(file, "the recovery key and the header");
		const before = statSync(file);
		await wipeFile(file);
		const after = statSync(file);
		expect(after.ino).toBe(before.ino);
		expect(after.size).toBe(before.size);
		expect(readFileSync(file).every((b) => b === 0)).toBe(true);
	});

	test("a failing cryptsetup writes nothing and leaves nothing behind", async () => {
		const shareDir = join(base, "share");
		const { mkdirSync } = await import("node:fs");
		mkdirSync(shareDir);
		await expect(
			writeHeaderBackup(
				{
					device: "/dev/x",
					cryptsetup: async (args) => {
						writeFileSync(
							args[args.indexOf("--header-backup-file") + 1] as string,
							"partial",
						);
						return 4;
					},
					makePrivateDir: () => makePrivateDir(join(base, "run")),
					store: fakeStore(shareDir),
					now: () => 0,
				},
				KEY,
			),
		).rejects.toThrow(/exit code 4/);
		expect(readdirSync(shareDir)).toEqual([]);
		expect(readdirSync(join(base, "run"))).toEqual([]);
	});
});

describe("the copies of the data disks' headers", () => {
	const A = "aaaaaaaa-1111-4222-8333-444455556666";
	const B = "bbbbbbbb-1111-4222-8333-444455556666";

	test("never meet the system's: another name, another key, and each tidies only its own", async () => {
		const store = fakeStore(base);
		const at = Date.UTC(2026, 10, 27, 9, 5, 3);
		const names = [
			await storeHeader(store, HEADER, KEY, dataHeader(A), at),
			await storeHeader(store, HEADER, KEY, dataHeader(A), at + 1000),
			await storeHeader(store, HEADER, KEY, dataHeader(B), at),
			await storeHeader(store, HEADER, KEY, SYSTEM_HEADER, at),
		];
		expect(names[0]).toBe(`neo-disk-header-${A}-20261127-090503.bin.enc`);
		expect(names.map((n) => HEADER_FILE.test(n))).toEqual([
			false,
			false,
			false,
			true,
		]);
		const file = readFileSync(join(base, names[0] ?? ""));
		expect(() => decryptHeader(file, KEY)).toThrow(/does not open this file/);
		expect(decryptHeader(file, KEY, DATA_HEADER_INFO).equals(HEADER)).toBe(
			true,
		);
		expect(
			await removeOtherHeaderBackups(store, names[1] ?? "", dataHeader(A)),
		).toEqual([names[0]]);
		await removeOtherHeaderBackups(store, names[3] ?? "");
		expect(readdirSync(base).sort()).toEqual(names.slice(1).sort());
	});
});

describe("removing the older copies", () => {
	test("deletes every header backup but the new one, and nothing else on the share", async () => {
		const { mkdirSync } = await import("node:fs");
		const dir = join(base, "s");
		mkdirSync(dir);
		for (const n of [
			"neo-luks-header-20261101-000000.bin.enc",
			"neo-luks-header-20261120-000000.bin.enc",
			"neo-luks-header-20261127-000000.bin.enc",
			"notes.txt",
		])
			writeFileSync(join(dir, n), "x");
		const store = fakeStore(dir);
		const removed = await removeOtherHeaderBackups(
			store,
			"neo-luks-header-20261127-000000.bin.enc",
		);
		expect(removed.sort()).toEqual([
			"neo-luks-header-20261101-000000.bin.enc",
			"neo-luks-header-20261120-000000.bin.enc",
		]);
		expect(readdirSync(dir).sort()).toEqual([
			"neo-luks-header-20261127-000000.bin.enc",
			"notes.txt",
		]);
	});

	test("one that cannot be deleted is named, and the others still go", async () => {
		const { mkdirSync } = await import("node:fs");
		const dir = join(base, "s");
		mkdirSync(dir);
		for (const n of [
			"neo-luks-header-20261101-000000.bin.enc",
			"neo-luks-header-20261102-000000.bin.enc",
			"neo-luks-header-20261127-000000.bin.enc",
		])
			writeFileSync(join(dir, n), "x");
		const store = fakeStore(dir);
		store.failOn.add("neo-luks-header-20261101-000000.bin.enc");
		await expect(
			removeOtherHeaderBackups(
				store,
				"neo-luks-header-20261127-000000.bin.enc",
			),
		).rejects.toThrow(/20261101/);
		expect(store.removed).toEqual(["neo-luks-header-20261102-000000.bin.enc"]);
	});
});

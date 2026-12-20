import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { listHeaderBackups } from "./header-list.js";

let root: string;
beforeEach(() => {
	root = mkdtempSync(join(tmpdir(), "neo-header-list-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("lists the header backups newest first and nothing else", async () => {
	const dir = join(root, "backups", "neo-luks-header");
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "neo-luks-header-20261101-000000.bin.enc"), "aa");
	writeFileSync(join(dir, "neo-luks-header-20261120-000000.bin.enc"), "bbbb");
	writeFileSync(join(dir, "notes.txt"), "x");
	utimesSync(
		join(dir, "neo-luks-header-20261101-000000.bin.enc"),
		1_000,
		1_000,
	);
	utimesSync(
		join(dir, "neo-luks-header-20261120-000000.bin.enc"),
		2_000,
		2_000,
	);
	const out = await listHeaderBackups("backups", root);
	expect(out.where).toBe("backups/neo-luks-header");
	expect(out.copies.map((c) => [c.name, c.bytes])).toEqual([
		["neo-luks-header-20261120-000000.bin.enc", 4],
		["neo-luks-header-20261101-000000.bin.enc", 2],
	]);
});

test("no share, or a share without the folder, lists as empty", async () => {
	expect(await listHeaderBackups(null, root)).toEqual({
		where: "",
		copies: [],
	});
	expect((await listHeaderBackups("backups", root)).copies).toEqual([]);
});

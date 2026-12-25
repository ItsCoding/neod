import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readDiskCounters } from "@neo/host";
import { afterAll, describe, expect, test } from "vitest";
import { advance } from "./meter.js";

// Layered and encrypted disks, from the files the kernel shows to the rows: what an app read and wrote is counted once. The lines
// are what Linux 6.12 does: LVM passes a request on with its cgroup, dm-crypt passes a read on with it and writes from a kernel
// thread, so the drive has no line of the write for the app (plan 1.2).

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

const READ = 40 * 512;
const WRITE = 100 * 512;

interface Layout {
	name: string;
	/** `dm-N` to its uuid. */
	dm: Record<string, string>;
	/** What the app's cgroup shows after `READ` and `WRITE`: `major:minor` to read and written bytes. */
	app: Record<string, [number, number]>;
	drive: "sda" | "sdb";
}

const LVM = "LVM-abcdef";
const LUKS = "CRYPT-LUKS2-abcdef-name";

const LAYOUTS: Layout[] = [
	{ name: "a plain disk", dm: {}, app: { "8:0": [READ, WRITE] }, drive: "sda" },
	{
		name: "a USB drive",
		dm: {},
		app: { "8:16": [READ, WRITE] },
		drive: "sdb",
	},
	{
		name: "LVM",
		dm: { "dm-0": LVM },
		app: { "253:0": [READ, WRITE], "8:0": [READ, WRITE] },
		drive: "sda",
	},
	{
		name: "LUKS",
		dm: { "dm-0": LUKS },
		app: { "253:0": [READ, WRITE], "8:0": [READ, 0] },
		drive: "sda",
	},
	{
		name: "LVM on LUKS",
		dm: { "dm-0": LUKS, "dm-1": LVM },
		app: { "253:1": [READ, WRITE], "253:0": [READ, WRITE], "8:0": [READ, 0] },
		drive: "sda",
	},
	{
		name: "LUKS on LVM",
		dm: { "dm-0": LVM, "dm-1": LUKS },
		app: { "253:1": [READ, WRITE], "253:0": [READ, 0], "8:0": [READ, 0] },
		drive: "sda",
	},
];

/** A tree with two drives and the layout's mappings, before (`done` false) or after the reading and writing. */
function tree(layout: Layout, done: boolean): string {
	const at = (bytes: number) => (done ? bytes : 0);
	const sectors = (bytes: number) => at(bytes) / 512;
	const disk = (major: number, minor: number, name: string, used: boolean) =>
		`${major} ${minor} ${name} 1 0 ${used ? sectors(READ) : 0} 0 1 0 ${used ? sectors(WRITE) : 0} 0 0 0 0\n`;
	const files: Record<string, string> = {
		"proc/uptime": done ? "160.00 1.00\n" : "100.00 1.00\n",
		"proc/sys/kernel/random/boot_id": "boot-1\n",
		"proc/diskstats":
			disk(8, 0, "sda", layout.drive === "sda") +
			disk(8, 16, "sdb", layout.drive === "sdb") +
			Object.keys(layout.dm)
				.map((name) => disk(253, Number(name.slice(3)), name, true))
				.join("") +
			disk(7, 0, "loop0", true),
		"sys/block/sda/diskseq": "1\n",
		"sys/block/sda/size": "100\n",
		"sys/block/sdb/diskseq": "2\n",
		"sys/block/sdb/size": "100\n",
		"sys/block/loop0/diskseq": "3\n",
		"sys/fs/cgroup/user.slice/io.stat": Object.entries(layout.app)
			.map(([dev, [r, w]]) => `${dev} rbytes=${at(r)} wbytes=${at(w)} rios=1\n`)
			.join(""),
	};
	for (const [name, uuid] of Object.entries(layout.dm))
		files[`sys/block/${name}/dm/uuid`] = `${uuid}\n`;
	const root = mkdtempSync(join(tmpdir(), "neo-layers-"));
	roots.push(root);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), content);
	}
	return root;
}

describe("each byte once", () => {
	test.each(LAYOUTS)("$name", async (layout) => {
		const before = await readDiskCounters(tree(layout, false));
		const after = await readDiskCounters(tree(layout, true));
		const first = advance(null, before, 0, () => true);
		const [interval] = advance(
			first.state,
			after,
			60_000,
			() => true,
		).intervals;
		expect(interval?.groups).toEqual([
			{ path: "user.slice", read: READ, write: WRITE },
		]);
		const drive = interval?.drives.find((d) => d.name === layout.drive);
		expect(drive).toEqual({ name: layout.drive, read: READ, write: WRITE });
		// nothing is left over, and nothing is owed
		expect(interval?.systemRest).toEqual({ read: 0, write: 0 });
		expect(first.state.debt.system).toEqual({ read: 0, write: 0 });
	});
});

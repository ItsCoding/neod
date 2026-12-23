import { describe, expect, test } from "vitest";
import {
	diffStats,
	NfsActivity,
	parseMountstats,
	shareDelta,
} from "./nfs-activity.js";

const ROOT = "/mnt/neo";

// The shape the kernel writes; only the lines the parser reads are filled with numbers that matter.
function share(opts: {
	mount?: string;
	fstype?: string;
	servRead?: number;
	servWrite?: number;
	ops?: Record<string, number>;
}): string {
	const ops = { GETATTR: 10, ...opts.ops };
	return [
		`device 192.168.1.5:/volume1/neo mounted on ${opts.mount ?? "/mnt/neo/nas"} with fstype ${opts.fstype ?? "nfs"} statvers=1.1`,
		"\topts:\trw,vers=3,proto=tcp",
		"\tage:\t1234",
		"\tevents:\t1 2 3",
		`\tbytes:\t0 0 0 0 ${opts.servRead ?? 0} ${opts.servWrite ?? 0} 0 0`,
		"\tRPC iostats version: 1.1  p/v: 100003/3 (nfs)",
		"\tper-op statistics",
		...Object.entries(ops).map(
			([op, n]) => `\t${op.padStart(12)}: ${n} ${n} 0 100 200 1 2 3`,
		),
		"",
	].join("\n");
}

const other = "device /dev/sda2 mounted on / with fstype ext4\n";

describe("parseMountstats", () => {
	test("reads the nfs mounts under the root and ignores everything else", () => {
		const text = [
			other,
			share({ servRead: 4096, ops: { READ: 3 } }),
			share({ mount: "/srv/elsewhere" }),
			share({ mount: "/mnt/neo/other", fstype: "nfs4" }),
			share({ mount: "/mnt/neo/x", fstype: "cifs" }),
		].join("\n");
		const parsed = parseMountstats(text, ROOT);
		expect([...parsed.keys()].sort()).toEqual([
			"/mnt/neo/nas",
			"/mnt/neo/other",
		]);
		expect(parsed.get("/mnt/neo/nas")).toEqual({
			device: "192.168.1.5:/volume1/neo",
			ops: { GETATTR: 10, READ: 3 },
			readBytes: 4096,
			writeBytes: 0,
		});
	});

	test("a path that only starts with the root name is not under it", () => {
		expect(
			parseMountstats(share({ mount: "/mnt/neo-other/nas" }), ROOT).size,
		).toBe(0);
	});
});

describe("diffStats", () => {
	const base = {
		device: "d",
		ops: { GETATTR: 5, READ: 2 },
		readBytes: 10,
		writeBytes: 0,
	};

	test("returns the growth per operation and marks data access", () => {
		const now = {
			...base,
			ops: { GETATTR: 9, READ: 5, WRITE: 1 },
			readBytes: 70,
			writeBytes: 8,
		};
		expect(diffStats(base, now)).toEqual({
			ops: { GETATTR: 4, READ: 3, WRITE: 1 },
			readBytes: 60,
			writeBytes: 8,
			data: true,
		});
	});

	test("only metadata is not data access", () => {
		const now = { ...base, ops: { GETATTR: 9, READ: 2 } };
		expect(diffStats(base, now)?.data).toBe(false);
	});

	test("nothing changed is null", () => {
		expect(diffStats(base, base)).toBeNull();
	});

	test("counters that went down (a remount) are not a window", () => {
		expect(diffStats(base, { ...base, ops: { GETATTR: 1 } })).toBeNull();
		expect(diffStats(base, { ...base, readBytes: 0 })).toBeNull();
	});
});

describe("NfsActivity", () => {
	function setup(texts: string[]) {
		const lines: Array<{
			level: string;
			o: Record<string, unknown>;
			m: string;
		}> = [];
		let t = 0;
		const log = {
			info: (o: object, m: string) =>
				lines.push({ level: "info", o: o as never, m }),
			debug: (o: object, m: string) =>
				lines.push({ level: "debug", o: o as never, m }),
		};
		const queue = [...texts];
		const activity = new NfsActivity({
			root: ROOT,
			log,
			clock: () => (t += 60_000),
			read: async () => {
				const next = queue.shift();
				if (next === undefined) throw new Error("no more");
				return next;
			},
		});
		return { activity, lines };
	}

	test("the first look is only the baseline", async () => {
		const { activity, lines } = setup([share({})]);
		await activity.sample();
		expect(lines).toEqual([]);
	});

	test("reads and writes between two looks are an info line with the window", async () => {
		const { activity, lines } = setup([
			share({ servRead: 0, ops: { READ: 1 } }),
			share({ servRead: 8192, servWrite: 100, ops: { READ: 3, WRITE: 1 } }),
		]);
		await activity.sample();
		await activity.sample();
		expect(lines).toHaveLength(1);
		expect(lines[0]).toMatchObject({
			level: "info",
			m: "nfs activity on /mnt/neo/nas",
			o: {
				share: "/mnt/neo/nas",
				ops: { READ: 2, WRITE: 1 },
				readBytes: 8192,
				writeBytes: 100,
				windowMs: 60_000,
			},
		});
	});

	test("metadata only goes to debug", async () => {
		const { activity, lines } = setup([
			share({ ops: { GETATTR: 1 } }),
			share({ ops: { GETATTR: 4 } }),
		]);
		await activity.sample();
		await activity.sample();
		expect(lines.map((l) => l.level)).toEqual(["debug"]);
	});

	test("an unreadable mountstats switches it off quietly", async () => {
		const { activity, lines } = setup([]);
		await activity.sample();
		await activity.sample();
		expect(lines).toHaveLength(1);
		expect(lines[0]?.level).toBe("debug");
	});
});

describe("shareDelta", () => {
	const stats = (opts: Parameters<typeof share>[0]) => {
		const found = parseMountstats(share(opts), ROOT).get("/mnt/neo/nas");
		if (!found) throw new Error("no share");
		return found;
	};

	test("splits the requests into data, folder listings and checks", () => {
		const before = stats({ ops: { READ: 1, READDIRPLUS: 1, ACCESS: 1 } });
		const now = stats({
			servRead: 4096,
			servWrite: 100,
			ops: {
				READ: 3,
				COMMIT: 1,
				READDIR: 2,
				READDIRPLUS: 4,
				ACCESS: 2,
				GETATTR: 15,
				FSSTAT: 1,
			},
		});
		expect(shareDelta(before, now)).toEqual({
			readBytes: 4096,
			writeBytes: 100,
			dataOps: 3,
			listOps: 5,
			checkOps: 7,
		});
	});

	test("is all zero for a first look, an idle share and counters that began again", () => {
		const nothing = {
			readBytes: 0,
			writeBytes: 0,
			dataOps: 0,
			listOps: 0,
			checkOps: 0,
		};
		const now = stats({ servRead: 10, ops: { READ: 1 } });
		expect(shareDelta(undefined, now)).toEqual(nothing);
		expect(shareDelta(now, now)).toEqual(nothing);
		expect(shareDelta(stats({ servRead: 500, ops: { READ: 9 } }), now)).toEqual(
			nothing,
		);
	});
});

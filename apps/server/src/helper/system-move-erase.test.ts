import {
	chmodSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Drive,
	type DriveList,
	type SystemMoveEraseProgress,
	SystemMoveRecord,
} from "@neo/shared";
import { afterEach, describe, expect, it } from "vitest";
import type { DriveFacts } from "./drive-eligibility.js";
import { readMoveRecord } from "./system-move.js";
import {
	createSystemMoveEraseModule,
	ERASE_BINS,
	type EraseDeps,
	type ExecCall,
	failureOf,
	oldDiskEntries,
	parseHdparm,
	parseNvmeIdCtrl,
	recordText,
	sanitizeState,
	writeMoveRecordVia,
} from "./system-move-erase.js";

const T0 = Date.UTC(2026, 12 - 1, 21, 12);
const DAY = 24 * 60 * 60 * 1000;
const MIB = 2 ** 20;
const HOURS = 60 * 60 * 1000;

const drive = (over: Partial<Drive> = {}): Drive => ({
	id: "old-id",
	path: "/dev/sda",
	model: "Test SSD",
	vendor: null,
	serial: "NEOSSD000001",
	bus: "sata",
	sizeBytes: 10 * MIB,
	removable: false,
	readOnly: false,
	table: "gpt",
	tableId: "aaaa-1",
	partitions: [
		{
			path: "/dev/sda1",
			number: 1,
			start: MIB,
			sizeBytes: 8 * MIB,
			fsType: "ext4",
			label: null,
			uuid: null,
			mountpoints: [],
			usedBytes: null,
			use: [],
		},
	],
	use: ["old-system"],
	changeable: false,
	lockedReason: "The old system disk: the way back until 2026-12-21",
	...over,
});

const newDisk = (): Drive =>
	drive({
		id: "new-id",
		path: "/dev/nvme0n1",
		serial: "NEOMOVE000002",
		bus: "nvme",
		tableId: "bbbb-2",
		use: ["system"],
		lockedReason: "Holds the system",
	});

const keptRecord = (
	over: Partial<SystemMoveRecord> = {},
): SystemMoveRecord => ({
	version: 1,
	role: "target",
	state: "kept",
	mode: "encrypted",
	startedAt: T0 - 20 * DAY,
	cutoverAt: T0 - 10 * DAY,
	finishedAt: T0 - 9 * DAY,
	keepUntil: T0 - 2 * DAY,
	source: {
		path: "/dev/sda",
		serial: "NEOSSD000001",
		model: "Test SSD",
		tableId: "aaaa-1",
		sizeBytes: 10 * MIB,
		partUuids: ["11111111-1111-4111-8111-111111111111"],
	},
	target: {
		path: "/dev/nvme0n1",
		serial: "NEOMOVE000002",
		model: "NVMe SSD",
		tableId: "bbbb-2",
		sizeBytes: 20 * MIB,
		partUuids: [],
	},
	...over,
});

const FACTS: DriveFacts = {
	systemKnown: true,
	systemDisks: ["/dev/nvme0n1"],
	stateDisks: [],
	poolDisks: [],
	heldDisks: [],
	keptDisks: ["/dev/sda"],
	keptReason: "The old system disk: the way back",
};

const HDPARM_OK = `
/dev/sda:

ATA device, with non-removable media
Security:
	Master password revision code = 65534
		supported
	not	enabled
	not	locked
	not	frozen
	not	expired: security count
		supported: enhanced erase
	4min for SECURITY ERASE UNIT. 4min for ENHANCED SECURITY ERASE UNIT.
Logical Unit WWN Device Identifier: 5000000000000001
`;
const hdparm = (over: {
	frozen?: boolean;
	enabled?: boolean;
	supported?: boolean;
	enhanced?: boolean;
}) =>
	HDPARM_OK.replace(
		"\t\tsupported\n\t",
		over.supported === false ? "\t\tnot supported\n\t" : "\t\tsupported\n\t",
	)
		.replace("\tnot\tenabled", over.enabled ? "\t\tenabled" : "\tnot\tenabled")
		.replace("\tnot\tfrozen", over.frozen ? "\t\tfrozen" : "\tnot\tfrozen")
		.replace(
			"\t\tsupported: enhanced erase\n",
			over.enhanced === false ? "" : "\t\tsupported: enhanced erase\n",
		);

const NVME_IDCTRL = (oacs: number, fna: number, sanicap: number, nn = 1) =>
	JSON.stringify({ oacs, fna, sanicap, nn });

interface Rig {
	deps: EraseDeps;
	events: string[];
	calls: ExecCall[];
	records: SystemMoveRecord[];
	state: { record: SystemMoveRecord | null; broken: boolean; now: number };
	module: ReturnType<typeof createSystemMoveEraseModule>;
	progress: SystemMoveEraseProgress[];
}

const ARGS = { driveId: "old-id", serial: "NEOSSD000001", tableId: "aaaa-1" };

function rig(
	opts: {
		record?: SystemMoveRecord | null;
		broken?: boolean;
		drives?: Drive[];
		facts?: Partial<DriveFacts>;
		/** Answers a program; undefined: success with empty output. */
		exec?: (
			call: ExecCall,
			calls: ExecCall[],
		) => { code: number | null; stdout?: string; stderr?: string } | undefined;
		missing?: string[];
		now?: number;
	} = {},
): Rig {
	const events: string[] = [];
	const calls: ExecCall[] = [];
	const records: SystemMoveRecord[] = [];
	const state = {
		record: opts.record === undefined ? keptRecord() : opts.record,
		broken: opts.broken ?? false,
		now: opts.now ?? T0,
	};
	const list = (): DriveList => ({
		drives: opts.drives ?? [drive(), newDisk()],
		at: T0,
	});
	const deps: EraseDeps = {
		bins: {
			systemdRun: "/usr/bin/systemd-run",
			nvme: "/usr/sbin/nvme",
			hdparm: "/usr/sbin/hdparm",
			blkdiscard: "/usr/sbin/blkdiscard",
			wipefs: "/usr/sbin/wipefs",
			efibootmgr: "/usr/bin/efibootmgr",
			dd: "/usr/bin/dd",
			tee: "/usr/bin/tee",
			sync: "/usr/bin/sync",
			mv: "/usr/bin/mv",
		},
		exec: async (call) => {
			calls.push(call);
			events.push(`${call.file.split("/").pop()} ${call.args.join(" ")}`);
			const scripted = opts.exec?.(call, calls);
			return {
				code: scripted?.code ?? 0,
				stdout: scripted?.stdout ?? "",
				...(scripted?.stderr === undefined ? {} : { stderr: scripted.stderr }),
			};
		},
		exists: async (path) => !(opts.missing ?? []).includes(path),
		readDrives: async () => ({
			list: list(),
			facts: { ...FACTS, ...opts.facts },
		}),
		readRecord: async () => ({ record: state.record, broken: state.broken }),
		writeRecord: async (record) => {
			const first =
				record.eraseStartedAt !== undefined &&
				state.record?.eraseStartedAt === undefined;
			events.push(
				`record ${record.state}${first ? " started" : ""}${record.ataPasswordSet ? " +password" : ""}${record.method ? ` ${record.method}` : ""}`,
			);
			records.push(record);
			state.record = record;
		},
		now: () => state.now,
		sleep: async (ms) => {
			state.now += ms;
		},
		chunkBytes: 4 * MIB,
		sanitizePollMs: 1000,
		sanitizeMaxMs: 60_000,
	};
	const module = createSystemMoveEraseModule(deps);
	return { deps, events, calls, records, state, module, progress: [] };
}

const erase = (r: Rig, args = ARGS) =>
	r.module.ops["system-move.erase-old"](args, {
		signal: new AbortController().signal,
		progress: (p) => r.progress.push(p as SystemMoveEraseProgress),
	});

/** The run stopped before the end: the only thing it wrote to the record is the note that the erase was started (never `erased`). */
const onlyStarted = (r: Rig): void => {
	expect(r.records.some((rec) => rec.state === "erased")).toBe(false);
	expect(r.state.record).toMatchObject({
		state: "kept",
		eraseStartedAt: T0,
		eraseDriveId: "old-id",
	});
};

const destructive = (r: Rig): string[] =>
	r.events.filter((e) =>
		/^(nvme format|nvme sanitize |hdparm --user-master|blkdiscard|dd |wipefs|efibootmgr -b|record)/.test(
			e,
		),
	);

describe("the refusals (nothing runs, nothing is written)", () => {
	const refused = async (r: Rig, message: RegExp, args = ARGS) => {
		await expect(erase(r, args)).rejects.toThrow(message);
		expect(r.calls).toEqual([]);
		expect(r.records).toEqual([]);
	};

	it("no record, a broken record, a record of the old root", async () => {
		await refused(rig({ record: null }), /No system move is recorded/);
		await refused(rig({ record: null, broken: true }), /cannot be read/);
		await refused(
			rig({ record: keptRecord({ role: "source", state: "copied" }) }),
			/still runs from the old system disk/,
		);
	});

	it("a move that is not finished or an old disk that was erased already", async () => {
		await refused(
			rig({ record: keptRecord({ state: "trial" }) }),
			/not finished/,
		);
		await refused(
			rig({ record: keptRecord({ state: "erased" }) }),
			/erased already/,
		);
	});

	it("before the keep period is over, to the millisecond", async () => {
		const keepUntil = T0 + 3 * DAY;
		await refused(
			rig({ record: keptRecord({ keepUntil }) }),
			/the way back until 2026-12-24/,
		);
		await refused(
			rig({ record: keptRecord({ keepUntil: T0 + 1 }) }),
			/the way back until/,
		);
		const ok = rig({ record: keptRecord({ keepUntil: T0 }) });
		await expect(erase(ok)).resolves.toMatchObject({ ok: true });
	});

	it("a drive that is not there", async () => {
		await refused(rig(), /not there any more/, { ...ARGS, driveId: "other" });
	});

	it("the wrong serial, from the caller or from the disk", async () => {
		await refused(rig(), /not the old system disk/, {
			...ARGS,
			serial: "NEOMOVE000002",
		});
		await refused(
			rig({ drives: [drive({ serial: "SOMETHING" }), newDisk()] }),
			/not the old system disk/,
		);
	});

	it("the wrong table id, from the caller or from the disk, and an empty one on a disk that has a table", async () => {
		await refused(rig(), /not the old system disk/, {
			...ARGS,
			tableId: "zzzz",
		});
		await refused(
			rig({ drives: [drive({ tableId: "zzzz" }), newDisk()] }),
			/not the old system disk/,
		);
		await refused(rig(), /not the old system disk/, { ...ARGS, tableId: "" });
	});

	it("a mounted partition", async () => {
		const mounted = drive({
			partitions: [
				{
					...drive().partitions[0],
					mountpoints: ["/mnt/old"],
					use: ["mounted"],
				} as Drive["partitions"][number],
			],
		});
		await refused(
			rig({ drives: [mounted, newDisk()] }),
			/mounted at \/mnt\/old/,
		);
	});

	it("swap, LVM and the pool or the state of neod on it", async () => {
		await refused(
			rig({ drives: [drive({ use: ["old-system", "swap"] }), newDisk()] }),
			/swap/,
		);
		await refused(
			rig({ facts: { poolDisks: ["/dev/sda"] } }),
			/disks of the machines/,
		);
		await refused(
			rig({ facts: { stateDisks: ["/dev/sda"] } }),
			/neod's own data/,
		);
	});

	it("running from the old disk", async () => {
		await refused(
			rig({ facts: { systemDisks: ["/dev/nvme0n1", "/dev/sda"] } }),
			/runs from that disk/,
		);
	});

	it("/ not on the record's target", async () => {
		await refused(
			rig({ facts: { systemDisks: ["/dev/sdc"] } }),
			/does not run from the new system disk/,
		);
		await refused(
			rig({ drives: [drive()] }),
			/does not run from the new system disk/,
		);
	});

	it("a plan call is refused the same way, and runs nothing but reads", async () => {
		const r = rig({ record: keptRecord({ keepUntil: T0 + DAY }) });
		await expect(r.module.ops["system-move.erase-plan"](ARGS)).rejects.toThrow(
			/the way back until/,
		);
		expect(r.calls).toEqual([]);
	});
});

describe("NVMe", () => {
	const nvmeDrive = () => drive({ bus: "nvme", path: "/dev/sda" });
	const nvme = (idctrl: string, fail: string[] = []) =>
		rig({
			drives: [nvmeDrive(), newDisk()],
			exec: (call) => {
				if (call.args[0] === "id-ctrl") return { code: 0, stdout: idctrl };
				if (call.args[0] === "format" && fail.includes(call.args[1] ?? ""))
					return { code: 1 };
				if (
					call.args[0] === "format" &&
					fail.includes(call.args.find((a) => a.startsWith("--ses")) ?? "")
				)
					return { code: 1 };
				return undefined;
			},
		});

	it("user data erase when the drive does it: the programs in order and the record last", async () => {
		const r = nvme(NVME_IDCTRL(0x6, 0x4, 0));
		const out = await erase(r);
		expect(out).toMatchObject({ ok: true, method: "nvme-format-user" });
		expect(destructive(r)).toEqual([
			"record kept started",
			"nvme format /dev/sda --ses=1",
			"wipefs -a /dev/sda",
			"record erased nvme-format-user",
		]);
		expect(r.records.at(-1)).toMatchObject({
			role: "target",
			state: "erased",
			method: "nvme-format-user",
			erasedAt: T0,
		});
		expect(out.note).toMatch(/^Erased with NVMe format with user-data erase\./);
	});

	it("falls to the cryptographic erase when the user data erase fails, and says so", async () => {
		const r = nvme(NVME_IDCTRL(0x6, 0x4, 0), ["--ses=1"]);
		const out = await erase(r);
		expect(out.method).toBe("nvme-format-crypto");
		expect(out.note).toMatch(
			/tried before without success: NVMe format with user-data erase/i,
		);
		expect(r.events).toContain("nvme format /dev/sda --ses=2");
	});

	it("sanitize when there is no format, polled until done", async () => {
		let polls = 0;
		const r = rig({
			drives: [nvmeDrive(), newDisk()],
			exec: (call) => {
				if (call.args[0] === "id-ctrl")
					return { code: 0, stdout: NVME_IDCTRL(0, 0, 0x2) };
				if (call.args[0] === "sanitize-log") {
					polls += 1;
					return {
						code: 0,
						stdout: JSON.stringify({ sstat: polls < 3 ? 2 : 1 }),
					};
				}
				return undefined;
			},
		});
		const out = await erase(r);
		expect(out.method).toBe("nvme-sanitize");
		expect(polls).toBe(3);
		expect(r.events).toContain("nvme sanitize /dev/sda --sanact=2");
		expect(r.state.now).toBe(T0 + 2000);
	});

	it("a failed sanitize goes on to the discard", async () => {
		const r = rig({
			drives: [nvmeDrive(), newDisk()],
			exec: (call) => {
				if (call.args[0] === "id-ctrl")
					return { code: 0, stdout: NVME_IDCTRL(0, 0, 0x1) };
				if (call.args[0] === "sanitize-log")
					return { code: 0, stdout: JSON.stringify({ sstat: 3 }) };
				return undefined;
			},
		});
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(r.events).toContain("nvme sanitize /dev/sda --sanact=4");
	});

	it("no nvme-cli: the note says so and the discard runs", async () => {
		const r = rig({
			drives: [nvmeDrive(), newDisk()],
			missing: ["/usr/sbin/nvme"],
		});
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(out.note).toMatch(/nvme-cli package is not installed/);
		expect(r.calls.some((c) => c.file === "/usr/sbin/nvme")).toBe(false);
	});

	it("a drive that offers nothing is told so", async () => {
		const r = nvme(NVME_IDCTRL(0, 0, 0));
		const out = await erase(r);
		expect(out.note).toMatch(/offers no firmware erase/);
		expect(out.method).toBe("blkdiscard-secure");
	});
});

describe("SATA", () => {
	const sata = (hd: string, fail: (c: ExecCall) => boolean = () => false) =>
		rig({
			exec: (call) => {
				if (call.file.endsWith("hdparm") && call.args[0] === "-I")
					return { code: 0, stdout: hd };
				if (fail(call)) return { code: 1 };
				return undefined;
			},
		});

	it("enhanced erase: the password goes into the record before it is set, and out of it at the end", async () => {
		const r = sata(hdparm({}));
		const out = await erase(r);
		expect(out).toMatchObject({ method: "ata-secure-erase-enhanced" });
		expect(destructive(r)).toEqual([
			"record kept started",
			"record kept +password",
			"hdparm --user-master u --security-set-pass neod /dev/sda",
			"hdparm --user-master u --security-erase-enhanced neod /dev/sda",
			"wipefs -a /dev/sda",
			"record erased ata-secure-erase-enhanced",
		]);
		expect(r.records.at(-1)?.ataPasswordSet).toBeUndefined();
		expect(out.note).toMatch(
			/^Erased with firmware secure erase \(enhanced\)\./,
		);
	});

	it("plain erase when the drive has no enhanced one", async () => {
		const r = sata(hdparm({ enhanced: false }));
		const out = await erase(r);
		expect(out.method).toBe("ata-secure-erase");
		expect(r.events).toContain(
			"hdparm --user-master u --security-erase neod /dev/sda",
		);
	});

	it("a frozen drive skips the firmware erase and says how to unfreeze it", async () => {
		const r = sata(hdparm({ frozen: true }));
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(out.note).toMatch(
			/the drive was frozen; a suspend\/resume or a cold plug can unfreeze it/i,
		);
		expect(r.events.some((e) => e.includes("--security-set-pass"))).toBe(false);
		expect(r.records.every((rec) => rec.ataPasswordSet === undefined)).toBe(
			true,
		);
	});

	it("a drive without the feature goes to the discard", async () => {
		const r = sata(hdparm({ supported: false }));
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(out.note).toMatch(/offers no firmware erase/);
	});

	it("a password somebody else set is not touched", async () => {
		const r = sata(hdparm({ enabled: true }));
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(out.note).toMatch(/password that neod did not set/);
		expect(r.events.some((e) => e.includes("--security-set-pass"))).toBe(false);
	});

	it("a failed set-pass takes the word off again and goes on", async () => {
		const r = sata(hdparm({}), (c) => c.args.includes("--security-set-pass"));
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(destructive(r).slice(0, 5)).toEqual([
			"record kept started",
			"record kept +password",
			"hdparm --user-master u --security-set-pass neod /dev/sda",
			"hdparm --user-master u --security-disable neod /dev/sda",
			"record kept",
		]);
	});

	it("a failed erase after the set-pass: the drive is unlocked again and the word leaves the record", async () => {
		const r = sata(hdparm({}), (c) =>
			c.args.includes("--security-erase-enhanced"),
		);
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(r.events).toContain(
			"hdparm --user-master u --security-disable neod /dev/sda",
		);
		expect(r.records.at(-1)?.ataPasswordSet).toBeUndefined();
	});

	it("a run that was cut after the set-pass: the word is in the record, the drive has it, the erase goes on with it", async () => {
		const r = rig({
			record: keptRecord({ ataPasswordSet: "neod" }),
			exec: (call) =>
				call.file.endsWith("hdparm") && call.args[0] === "-I"
					? { code: 0, stdout: hdparm({ enabled: true }) }
					: undefined,
		});
		const out = await erase(r);
		expect(out.method).toBe("ata-secure-erase-enhanced");
		expect(r.events.some((e) => e.includes("--security-set-pass"))).toBe(false);
		expect(r.events).toContain(
			"hdparm --user-master u --security-erase-enhanced neod /dev/sda",
		);
		expect(r.records.at(-1)).toMatchObject({ state: "erased" });
		expect(r.records.at(-1)?.ataPasswordSet).toBeUndefined();
	});

	it("no hdparm: the note says so", async () => {
		const r = rig({ missing: ["/usr/sbin/hdparm"] });
		const out = await erase(r);
		expect(out.note).toMatch(/hdparm package is not installed/);
		expect(out.method).toBe("blkdiscard-secure");
	});

	it("a USB disk gets no firmware command at all", async () => {
		const r = rig({ drives: [drive({ bus: "usb" }), newDisk()] });
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-secure");
		expect(r.calls.some((c) => /hdparm|nvme/.test(c.file))).toBe(false);
	});
});

describe("the discard and the zero fill", () => {
	const noDiscard = (c: ExecCall) =>
		c.file.endsWith("blkdiscard") ? { code: 1 } : undefined;

	it("secure discard first, then discard with zeroes", async () => {
		const r = rig({
			exec: (c) => (c.args.includes("--secure") ? { code: 1 } : undefined),
		});
		const out = await erase(r);
		expect(out.method).toBe("blkdiscard-zero");
		expect(r.events).toContain("blkdiscard --secure /dev/sda");
		expect(r.events).toContain("blkdiscard -z /dev/sda");
	});

	it("dd in chunks with the exact byte counts, and the progress in bytes; the result says what zeros cannot do", async () => {
		const r = rig({ exec: noDiscard });
		const out = await erase(r);
		expect(out.method).toBe("zero-fill");
		const dds = r.calls.filter((c) => c.file === "/usr/bin/dd");
		// 10 MiB in chunks of 4 MiB: 4 + 4 + 2
		expect(
			dds.map((c) => c.args.filter((a) => /^(seek|count)=/.test(a))),
		).toEqual([
			[`seek=0`, `count=${4 * MIB}`],
			[`seek=${4 * MIB}`, `count=${4 * MIB}`],
			[`seek=${8 * MIB}`, `count=${2 * MIB}`],
		]);
		expect(dds[0]?.args).toEqual(
			expect.arrayContaining([
				"if=/dev/zero",
				"of=/dev/sda",
				"bs=1M",
				"oflag=direct,seek_bytes",
				"iflag=count_bytes",
				"conv=fsync",
			]),
		);
		const bytes = r.progress
			.filter((p) => p.step === "Writing zeros")
			.map((p) => p.bytes);
		expect(bytes).toEqual([4 * MIB, 8 * MIB, 10 * MIB]);
		expect(out.note).toMatch(/zeros only: remapped blocks may keep old data/);
		expect(out.note).toMatch(
			/tried before without success: secure discard of every block \(exit 1\); zeroing by the drive/i,
		);
	});

	it("a failed dd chunk fails the erase: nothing is wiped or recorded", async () => {
		let dd = 0;
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("blkdiscard")) return { code: 1 };
				if (c.file.endsWith("/dd")) {
					dd += 1;
					return dd === 2 ? { code: 1 } : undefined;
				}
				return undefined;
			},
		});
		await expect(erase(r)).rejects.toThrow(/could not be erased by any method/);
		expect(r.events.some((e) => e.startsWith("wipefs"))).toBe(false);
		onlyStarted(r);
		expect(r.state.record?.state).toBe("kept");
	});

	it("a stop request between chunks ends the erase without recording anything", async () => {
		const abort = new AbortController();
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("blkdiscard")) return { code: 1 };
				if (c.file.endsWith("/dd")) abort.abort();
				return undefined;
			},
		});
		await expect(
			r.module.ops["system-move.erase-old"](ARGS, { signal: abort.signal }),
		).rejects.toThrow(/stopped/);
		onlyStarted(r);
	});

	it("wipefs failing after a good erase asks for a rerun and records nothing", async () => {
		const r = rig({
			exec: (c) => (c.file.endsWith("wipefs") ? { code: 1 } : undefined),
		});
		await expect(erase(r)).rejects.toThrow(/signatures could not be cleared/);
		onlyStarted(r);
	});
});

describe("the name goes to another disk during the run (I1)", () => {
	const noDiscard = (c: ExecCall) =>
		c.file.endsWith("blkdiscard") ? { code: 1 } : undefined;

	/** `/dev/sda` answers as another drive once `swapped.now` is true; the real one is not listed under that name any more. */
	const swapWhen = (
		r: Rig,
		swapped: { now: boolean },
		other: Partial<Drive> = { serial: "BACKUPDISK0001" },
		base: Partial<Drive> = {},
	): void => {
		r.deps.readDrives = async () => ({
			list: {
				drives: [
					swapped.now ? drive({ ...base, ...other }) : drive(base),
					newDisk(),
				],
				at: T0,
			},
			facts: FACTS,
		});
	};
	/** Bytes that were written by a program after the swap. */
	const afterSwap = (r: Rig, at: number): string[] => destructive(r).slice(at);

	it("between two chunks of the zero fill: no byte reaches the other disk", async () => {
		const swapped = { now: false };
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("/dd")) swapped.now = true;
				return noDiscard(c);
			},
		});
		swapWhen(r, swapped);
		await expect(erase(r)).rejects.toThrow(
			/not the old system disk any more \(its serial number is another one\)/,
		);
		// exactly the first chunk ran, before the swap; the second never started
		expect(r.calls.filter((c) => c.file === "/usr/bin/dd")).toHaveLength(1);
		expect(r.events.some((e) => e.startsWith("wipefs"))).toBe(false);
		onlyStarted(r);
	});

	it("between two methods: the next method is not tried on the new name", async () => {
		const swapped = { now: false };
		const r = rig({
			exec: (c) => {
				if (c.args.includes("--secure")) {
					swapped.now = true;
					return { code: 1 };
				}
				return undefined;
			},
		});
		swapWhen(r, swapped);
		await expect(erase(r)).rejects.toThrow(/not the old system disk any more/);
		expect(r.events.filter((e) => e.startsWith("blkdiscard"))).toEqual([
			"blkdiscard --secure /dev/sda",
		]);
		expect(afterSwap(r, 2)).toEqual([]);
		onlyStarted(r);
	});

	it("in the middle of an ATA erase: the erase and the password removal do not run, the record keeps the password", async () => {
		const swapped = { now: false };
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("hdparm") && c.args[0] === "-I")
					return { code: 0, stdout: hdparm({}) };
				if (c.args.includes("--security-set-pass")) swapped.now = true;
				return undefined;
			},
		});
		swapWhen(r, swapped);
		await expect(erase(r)).rejects.toThrow(/not the old system disk any more/);
		expect(destructive(r)).toEqual([
			"record kept started",
			"record kept +password",
			"hdparm --user-master u --security-set-pass neod /dev/sda",
		]);
		expect(r.state.record?.ataPasswordSet).toBe("neod");
	});

	it("while an NVMe sanitize runs: its log is not read from the other drive", async () => {
		const swapped = { now: false };
		const r = rig({
			drives: [drive({ bus: "nvme" }), newDisk()],
			exec: (c) => {
				if (c.args[0] === "id-ctrl")
					return { code: 0, stdout: NVME_IDCTRL(0x0, 0x0, 0x2) };
				if (c.args[0] === "sanitize") swapped.now = true;
				return undefined;
			},
		});
		swapWhen(r, swapped, { serial: "BACKUPDISK0001" }, { bus: "nvme" });
		await expect(erase(r)).rejects.toThrow(/not the old system disk any more/);
		expect(r.events.some((e) => e.startsWith("nvme sanitize-log"))).toBe(false);
	});

	it.each([
		["gone", { path: "/dev/sdz" }, /it is gone/],
		["another size", { sizeBytes: 11 * MIB }, /its size is another one/],
		["another model", { model: "Other SSD" }, /its model is another one/],
		["no serial", { serial: null }, /its serial number is another one/],
		[
			"mounted now",
			{
				partitions: [
					{
						path: "/dev/sda1",
						number: 1,
						start: MIB,
						sizeBytes: 8 * MIB,
						fsType: "ext4",
						label: null,
						uuid: null,
						mountpoints: ["/mnt/x"],
						usedBytes: null,
						use: [],
					},
				],
			},
			/it is in use now/,
		],
	])("the same name, but %s: stopped", async (_name, other, why) => {
		const swapped = { now: false };
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("/dd")) swapped.now = true;
				return noDiscard(c);
			},
		});
		swapWhen(r, swapped, other as Partial<Drive>);
		await expect(erase(r)).rejects.toThrow(why);
		expect(r.calls.filter((c) => c.file === "/usr/bin/dd")).toHaveLength(1);
		onlyStarted(r);
	});

	it("a drive list that cannot be read stops the run too", async () => {
		const swapped = { now: false };
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("/dd")) swapped.now = true;
				return noDiscard(c);
			},
		});
		const read = r.deps.readDrives;
		r.deps.readDrives = async () => {
			if (swapped.now) throw new Error("lsblk failed");
			return read();
		};
		await expect(erase(r)).rejects.toThrow(/could not be read/);
		expect(r.calls.filter((c) => c.file === "/usr/bin/dd")).toHaveLength(1);
	});

	it("the check also runs right before wipefs", async () => {
		const swapped = { now: false };
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("blkdiscard")) swapped.now = true;
				return undefined;
			},
		});
		swapWhen(r, swapped);
		await expect(erase(r)).rejects.toThrow(/not the old system disk any more/);
		expect(r.events.some((e) => e.startsWith("wipefs"))).toBe(false);
	});
});

describe("the firmware entries", () => {
	it("deletes exactly the entries named 'neod old disk'", async () => {
		const r = rig({
			exec: (c) =>
				c.file.endsWith("efibootmgr") && c.args.length === 0
					? {
							code: 0,
							stdout: [
								"BootCurrent: 0001",
								"Boot0001* neod new disk\tHD(1,GPT)",
								"Boot0003* neod old disk\tHD(1,GPT)",
								"Boot0004  neod old disk\tHD(2,GPT)",
								"Boot0005* neod old disk 2\tHD(3,GPT)",
							].join("\n"),
						}
					: undefined,
		});
		await erase(r);
		const deletes = r.events.filter((e) => e.startsWith("efibootmgr -b"));
		expect(deletes).toEqual(["efibootmgr -b 0003 -B", "efibootmgr -b 0004 -B"]);
	});

	it("a firmware that cannot be read does not stop the erase, and the result says the entry may be left", async () => {
		const r = rig({
			exec: (c) => (c.file.endsWith("efibootmgr") ? { code: 2 } : undefined),
		});
		const out = await erase(r);
		expect(out.ok).toBe(true);
		expect(out.note).toMatch(/firmware entries could not be read/);
		expect(r.records.at(-1)?.state).toBe("erased");
	});

	// QEMU proof G14: the erase passed and left the entry, because it ran a program that is not there and said nothing
	it("runs efibootmgr where Debian 13 ships it", () => {
		expect(ERASE_BINS.efibootmgr).toBe("/usr/bin/efibootmgr");
	});

	it("a delete that fails is told, the record is written anyway", async () => {
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("efibootmgr") && c.args.length === 0)
					return { code: 0, stdout: "Boot0003* neod old disk\tHD(1,GPT)" };
				if (c.args[0] === "-b") return { code: 1 };
				return undefined;
			},
		});
		const out = await erase(r);
		expect(out.note).toMatch(/Boot0003 could not be deleted/);
		expect(r.records.at(-1)?.state).toBe("erased");
	});
});

describe("running it again", () => {
	it("after a cut between wipefs and the record: the disk has no table, the record says kept", async () => {
		const wiped = drive({
			table: null,
			tableId: null,
			partitions: [],
			use: ["old-system"],
		});
		const r = rig({
			drives: [wiped, newDisk()],
			record: keptRecord({
				eraseStartedAt: T0 - HOURS,
				eraseDriveId: "old-id",
			}),
		});
		const out = await erase(r, { ...ARGS, tableId: "" });
		expect(out.ok).toBe(true);
		expect(r.records.at(-1)?.state).toBe("erased");
		// the note of the first start stays as it was: no second "started" record
		expect(r.events.filter((e) => e.includes("started"))).toEqual([]);
		expect(r.records.at(-1)?.eraseStartedAt).toBe(T0 - HOURS);
	});

	const STARTED = { eraseStartedAt: T0 - HOURS, eraseDriveId: "old-id" };
	const BLANK = { table: null, tableId: null, partitions: [], use: [] };

	it("after a stopped erase the blank disk is the old disk again (N1): the same erase can run once more", async () => {
		// the first run started, the zero fill destroyed the table, the owner pressed Stop
		const first = rig();
		const abort = new AbortController();
		let chunks = 0;
		first.deps.exec = async (call) => {
			first.calls.push(call);
			if (call.file === "/usr/bin/dd") {
				chunks += 1;
				if (chunks === 1) abort.abort();
			}
			return { code: call.file.endsWith("blkdiscard") ? 1 : 0, stdout: "" };
		};
		await expect(
			first.module.ops["system-move.erase-old"](ARGS, { signal: abort.signal }),
		).rejects.toThrow(/stopped/);
		const left = first.state.record;
		expect(left).toMatchObject({ state: "kept", eraseStartedAt: T0 });
		// the disk now: no table (the page names an empty table id), the record is the one the run left
		const again = rig({
			drives: [drive({ ...BLANK }), newDisk()],
			record: left,
		});
		const out = await erase(again, { ...ARGS, tableId: "" });
		expect(out.ok).toBe(true);
		expect(again.records.at(-1)?.state).toBe("erased");
	});

	it.each([
		["another serial", { serial: "OTHER" }],
		["another size", { sizeBytes: 11 * MIB }],
		["another model", { model: "Other SSD" }],
		["another drive id (WWN)", { id: "wwn-0x5000000000000009" }],
		["a partition table of its own", { table: "gpt", tableId: "cccc-3" }],
		["a partition", { partitions: [drive().partitions[0] as never] }],
		["a use (mounted somewhere)", { use: ["mounted"] }],
	] as const)(
		"a blank disk with %s does not qualify as the old disk",
		async (_name, other) => {
			const lookalike = drive({ ...BLANK, ...(other as Partial<Drive>) });
			const r = rig({
				drives: [lookalike, newDisk()],
				record: keptRecord(STARTED),
			});
			await expect(
				erase(r, { ...ARGS, driveId: lookalike.id, tableId: "" }),
			).rejects.toThrow(
				/not the old system disk|cannot be changed|mounted|in use/i,
			);
			expect(r.calls).toEqual([]);
			expect(r.records).toEqual([]);
		},
	);

	it("two identical blank disks behind a USB bridge (the same serial and id): the erase is refused for both, nothing is written (M4 fix 2, Minor 1)", async () => {
		const first = drive({ ...BLANK });
		const second = drive({ ...BLANK, path: "/dev/sdc" });
		for (const target of [first, second]) {
			const r = rig({
				drives: [first, second, newDisk()],
				record: keptRecord(STARTED),
			});
			await expect(
				erase(r, { ...ARGS, driveId: target.id, tableId: "" }),
			).rejects.toThrow(/not the old system disk/);
			expect(r.calls).toEqual([]);
			expect(r.records).toEqual([]);
		}
		// with one of them gone it is the old disk again
		const alone = rig({
			drives: [first, newDisk()],
			record: keptRecord(STARTED),
		});
		expect((await erase(alone, { ...ARGS, tableId: "" })).ok).toBe(true);
	});

	it("a blank disk of the same serial is not the old disk when the record does not say an erase was started", async () => {
		const r = rig({ drives: [drive({ ...BLANK }), newDisk()] });
		await expect(erase(r, { ...ARGS, tableId: "" })).rejects.toThrow(
			/not the old system disk/,
		);
		expect(r.calls).toEqual([]);
	});

	it("a blank disk is not accepted for a record that is not the target's kept record", async () => {
		for (const record of [
			keptRecord({ ...STARTED, state: "trial", keepUntil: null }),
			keptRecord({ ...STARTED, state: "erased" }),
		]) {
			const r = rig({ drives: [drive({ ...BLANK }), newDisk()], record });
			await expect(erase(r, { ...ARGS, tableId: "" })).rejects.toThrow();
			expect(r.calls).toEqual([]);
		}
	});

	it("a disk without a table is not accepted when the caller names a table id", async () => {
		const wiped = drive({ table: null, tableId: null, partitions: [] });
		const record = keptRecord({
			eraseStartedAt: T0 - HOURS,
			eraseDriveId: "old-id",
		});
		await expect(
			erase(rig({ drives: [wiped, newDisk()], record })),
		).rejects.toThrow(/not the old system disk/);
	});

	it("a disk without a table whose serial is another one is refused", async () => {
		const wiped = drive({
			table: null,
			tableId: null,
			partitions: [],
			serial: "OTHER",
		});
		await expect(
			erase(rig({ drives: [wiped, newDisk()] }), { ...ARGS, tableId: "" }),
		).rejects.toThrow(/not the old system disk/);
	});

	it("an erased record cannot be erased again", async () => {
		const r = rig();
		await erase(r);
		await expect(erase(r)).rejects.toThrow(/erased already/);
	});

	it("a second call while one runs is refused", async () => {
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const r = rig();
		const original = r.deps.exec;
		r.deps.exec = async (call) => {
			if (call.file.endsWith("blkdiscard")) await gate;
			return original(call);
		};
		const first = erase(r);
		await new Promise((resolve) => setTimeout(resolve, 5));
		await expect(erase(r)).rejects.toThrow(/being erased already/);
		release();
		await first;
	});

	it("a drive whose layout changes while neod gets ready is refused", async () => {
		const r = rig();
		let reads = 0;
		r.deps.readDrives = async () => {
			reads += 1;
			return {
				list: {
					drives: [
						drive(
							reads > 1
								? { partitions: [], table: "gpt", sizeBytes: 11 * MIB }
								: {},
						),
						newDisk(),
					],
					at: T0,
				},
				facts: FACTS,
			};
		};
		await expect(erase(r)).rejects.toThrow(
			/changed while neod was getting ready/,
		);
		expect(destructive(r)).toEqual([]);
	});
});

describe("erase-plan", () => {
	it("lists the methods in order with the note and runs only reads", async () => {
		const r = rig({
			drives: [drive({ bus: "nvme" }), newDisk()],
			exec: (c) =>
				c.args[0] === "id-ctrl"
					? { code: 0, stdout: NVME_IDCTRL(0x6, 0x4, 0x1) }
					: undefined,
		});
		const plan = await r.module.ops["system-move.erase-plan"](ARGS);
		expect(plan.methods).toEqual([
			"nvme-format-user",
			"nvme-format-crypto",
			"nvme-sanitize",
			"blkdiscard-secure",
			"blkdiscard-zero",
			"zero-fill",
		]);
		expect(r.events).toEqual([`nvme id-ctrl /dev/sda --output-format=json`]);
		expect(r.records).toEqual([]);
	});

	it("names a frozen drive", async () => {
		const r = rig({
			exec: (c) =>
				c.file.endsWith("hdparm")
					? { code: 0, stdout: hdparm({ frozen: true }) }
					: undefined,
		});
		const plan = await r.module.ops["system-move.erase-plan"](ARGS);
		expect(plan.methods[0]).toBe("blkdiscard-secure");
		expect(plan.note).toMatch(/frozen/);
	});
});

describe("the pieces", () => {
	it("parseHdparm reads the Security block and nothing outside it", () => {
		expect(parseHdparm(hdparm({}))).toEqual({
			supported: true,
			enhanced: true,
			enabled: false,
			locked: false,
			frozen: false,
		});
		expect(parseHdparm(hdparm({ frozen: true, enabled: true }))).toMatchObject({
			frozen: true,
			enabled: true,
		});
		expect(parseHdparm("nothing here")).toEqual({
			supported: false,
			enhanced: false,
			enabled: false,
			locked: false,
			frozen: false,
		});
		// a "supported" word after the block is not the drive's
		expect(
			parseHdparm(`${hdparm({ supported: false })}\n\t\tsupported\n`).supported,
		).toBe(false);
	});

	it("parseNvmeIdCtrl and sanitizeState", () => {
		expect(parseNvmeIdCtrl(NVME_IDCTRL(0x6, 0x4, 0x7))).toEqual({
			format: true,
			crypto: true,
			sanCrypto: true,
			sanBlock: true,
			sanOverwrite: true,
			oneNamespace: true,
			formatsAll: false,
		});
		expect(parseNvmeIdCtrl("not json")).toBeNull();
		expect(parseNvmeIdCtrl(NVME_IDCTRL(0, 0, 0))?.format).toBe(false);
		expect(sanitizeState('{"sstat":1}')).toBe("done");
		expect(sanitizeState('{"sstat":2}')).toBe("running");
		expect(sanitizeState('{"sstat":0x3}'.replace("0x3", "3"))).toBe("failed");
		expect(sanitizeState('{"sstat":257}')).toBe("done");
		expect(sanitizeState("{}")).toBeNull();
	});

	it("oldDiskEntries matches the label exactly", () => {
		expect(
			oldDiskEntries(
				"Boot0003* neod old disk\tHD\nBoot0004* neod old disk x\tHD\nBoot000a* neod old disk\tHD",
			),
		).toEqual(["0003", "000A"]);
	});
});

describe("the record file", () => {
	let dir = "";
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	it("recordText is read back by the schema, with one key per line like the shell tool's", () => {
		const rec = keptRecord({
			erasedAt: T0,
			method: "zero-fill",
			state: "erased",
			ataPasswordSet: "neod",
		});
		const text = recordText(rec);
		expect(SystemMoveRecord.parse(JSON.parse(text))).toEqual(rec);
		expect(text).toContain('\n  "state": "erased",\n');
		expect(text).toContain('\n  "keepUntil": ');
		expect(text).toMatch(
			/\n {2}"source": \{ "path": "\/dev\/sda", "serial": "NEOSSD000001", /,
		);
		expect(text.endsWith("}\n")).toBe(true);
		const plain = recordText(keptRecord());
		expect(SystemMoveRecord.parse(JSON.parse(plain))).toEqual(keptRecord());
		expect(plain).not.toContain("erasedAt");
	});

	it("writeMoveRecordVia: tee of the text, sync, mv over the record, sync; and what it wrote is read back", async () => {
		dir = mkdtempSync(join(tmpdir(), "neo-move-erase-"));
		const file = join(dir, "system-move.json");
		const bins = rig().deps.bins;
		const seen: string[] = [];
		const exec: EraseDeps["exec"] = async (call) => {
			seen.push(`${call.file} ${call.args.join(" ")}`);
			if (call.stdin !== undefined)
				writeFileSync(`${file}.new`, call.stdin, { mode: 0o644 });
			if (call.file === bins.mv) renameSync(`${file}.new`, file);
			return { code: 0, stdout: "" };
		};
		await writeMoveRecordVia(
			exec,
			bins,
			file,
			keptRecord({ state: "erased", method: "zero-fill", erasedAt: T0 }),
		);
		expect(seen).toEqual([
			`/usr/bin/tee ${file}.new`,
			"/usr/bin/sync ",
			`/usr/bin/mv -f ${file}.new ${file}`,
			"/usr/bin/sync ",
		]);
		chmodSync(file, 0o644);
		const read = await readMoveRecord({
			path: file,
			rootUid: process.getuid?.() ?? 0,
		});
		expect(read.record).toMatchObject({
			state: "erased",
			method: "zero-fill",
			erasedAt: T0,
		});
		expect(readFileSync(file, "utf8")).toContain('"method": "zero-fill"');
	});

	it("a step that fails stops the write and says so; the record file is not replaced", async () => {
		const bins = rig().deps.bins;
		const seen: string[] = [];
		const exec: EraseDeps["exec"] = async (call) => {
			seen.push(call.file);
			return { code: call.file === bins.sync ? 1 : 0, stdout: "" };
		};
		await expect(
			writeMoveRecordVia(exec, bins, "/etc/neo/system-move.json", keptRecord()),
		).rejects.toThrow(/could not be written/);
		expect(seen).toEqual([bins.tee, bins.sync]);
	});

	it("a record at the limits of the schema still fits in 4 KiB and is written", async () => {
		const bins = rig().deps.bins;
		let ran = 0;
		const big = keptRecord({
			source: {
				...keptRecord().source,
				model: "x".repeat(128),
				path: `/dev/${"a".repeat(120)}`,
				serial: "s".repeat(128),
			},
		});
		const many = {
			...big,
			target: {
				...big.target,
				partUuids: Array.from(
					{ length: 8 },
					() => "11111111-1111-4111-8111-111111111111",
				),
			},
		};
		await writeMoveRecordVia(
			async () => {
				ran += 1;
				return { code: 0, stdout: "" };
			},
			bins,
			"/x",
			many,
		);
		expect(ran).toBe(4);
	});
});

describe("fix round 2: sanitize, the pinned identity, the program's own words", () => {
	const nvmeDrive = () => drive({ bus: "nvme", path: "/dev/sda" });
	const sanitizeRig = (
		log: (poll: number) => {
			code: number | null;
			stdout?: string;
			stderr?: string;
		},
		signal?: () => void,
	) => {
		let polls = 0;
		return {
			polls: () => polls,
			rig: rig({
				drives: [nvmeDrive(), newDisk()],
				exec: (call) => {
					if (call.args[0] === "id-ctrl")
						return { code: 0, stdout: NVME_IDCTRL(0, 0, 0x2) };
					if (call.args[0] === "sanitize-log") {
						polls += 1;
						signal?.();
						return log(polls);
					}
					return undefined;
				},
			}),
		};
	};

	it("a sanitize that ended with SSTAT 4 (completed with deallocation) is a success: no other method runs (M2)", async () => {
		const s = sanitizeRig((n) => ({
			code: 0,
			stdout: JSON.stringify({ sstat: n < 2 ? 2 : 4 }),
		}));
		const out = await erase(s.rig);
		expect(out.method).toBe("nvme-sanitize");
		expect(s.polls()).toBe(2);
		expect(s.rig.events.some((e) => /^(blkdiscard|dd )/.test(e))).toBe(false);
		expect(s.rig.records.at(-1)).toMatchObject({
			state: "erased",
			method: "nvme-sanitize",
		});
	});

	it("sanitizeState reads status 4 (also as a field with a status) as done", () => {
		expect(sanitizeState('{"sstat":4}')).toBe("done");
		expect(sanitizeState('{"sstat":260}')).toBe("done");
		expect(sanitizeState('{"sstat":{"status":4}}')).toBe("done");
		expect(sanitizeState('{"sstat":5}')).toBeNull();
	});

	it("the stop signal ends the sanitize poll: no more log reads, no next method (M-b)", async () => {
		const abort = new AbortController();
		const s = sanitizeRig(
			() => ({ code: 0, stdout: JSON.stringify({ sstat: 2 }) }),
			() => {
				if (s.polls() === 2) abort.abort();
			},
		);
		await expect(
			s.rig.module.ops["system-move.erase-old"](ARGS, {
				signal: abort.signal,
			}),
		).rejects.toThrow(/stopped.*still be sanitizing/);
		expect(s.polls()).toBe(2);
		expect(s.rig.events.some((e) => /^(blkdiscard|dd |wipefs)/.test(e))).toBe(
			false,
		);
		expect(s.rig.records.some((rec) => rec.state === "erased")).toBe(false);
	});

	// reads: check, the check again before the first destructive call, then one per program
	const swapAfterReads = (r: Rig, reads: number, other: Partial<Drive>) => {
		let n = 0;
		r.deps.readDrives = async () => {
			n += 1;
			return {
				list: {
					drives: [drive(n > reads ? other : {}), newDisk()],
					at: T0,
				},
				facts: FACTS,
			};
		};
	};
	const noDiskProgram = (r: Rig) =>
		r.events.some((e) =>
			/^(nvme format|nvme sanitize|blkdiscard|dd |wipefs)/.test(e),
		);

	it("the same serial on a disk with another drive id (WWN) is not the disk (M-a)", async () => {
		const r = rig({
			exec: (c) => (c.file.endsWith("hdparm") ? { code: 1 } : undefined),
		});
		swapAfterReads(r, 2, { id: "wwn-0x5000000000000009" });
		await expect(erase(r)).rejects.toThrow(/its identity is another one/);
		expect(noDiskProgram(r)).toBe(false);
	});

	it("before the first destructive program another partition table stops the run (M-a)", async () => {
		const r = rig();
		swapAfterReads(r, 2, { tableId: "cccc-3" });
		await expect(erase(r)).rejects.toThrow(
			/its partition table is another one/,
		);
		expect(noDiskProgram(r)).toBe(false);
	});

	it("after the first destructive program the missing table is expected: the zero fill runs to the end (M-a)", async () => {
		const r = rig({
			exec: (c) => (c.file.endsWith("blkdiscard") ? { code: 1 } : undefined),
		});
		let after = false;
		const base = r.deps.exec;
		r.deps.exec = async (c) => {
			if (c.file === "/usr/bin/dd") after = true;
			return base(c);
		};
		r.deps.readDrives = async () => ({
			list: {
				drives: [
					after
						? drive({ table: null, tableId: null, partitions: [] })
						: drive(),
					newDisk(),
				],
				at: T0,
			},
			facts: FACTS,
		});
		const out = await erase(r);
		expect(out.method).toBe("zero-fill");
		expect(r.calls.filter((c) => c.file === "/usr/bin/dd")).toHaveLength(3);
	});

	it("a disk swapped part-way through the zero fill says how far the zeros had come (M-g)", async () => {
		const r = rig({
			exec: (c) => (c.file.endsWith("blkdiscard") ? { code: 1 } : undefined),
		});
		let dd = 0;
		const base = r.deps.exec;
		r.deps.exec = async (c) => {
			if (c.file === "/usr/bin/dd") dd += 1;
			return base(c);
		};
		r.deps.readDrives = async () => ({
			list: {
				drives: [drive(dd >= 1 ? { serial: "BACKUPDISK0001" } : {}), newDisk()],
				at: T0,
			},
			facts: FACTS,
		});
		await expect(erase(r)).rejects.toThrow(
			/of zeros had been written to the old disk before/,
		);
	});

	it("a stop during the zero fill says how far it was (M-g)", async () => {
		const abort = new AbortController();
		const r = rig({
			exec: (c) => {
				if (c.file.endsWith("blkdiscard")) return { code: 1 };
				if (c.file === "/usr/bin/dd") abort.abort();
				return undefined;
			},
		});
		await expect(
			r.module.ops["system-move.erase-old"](ARGS, { signal: abort.signal }),
		).rejects.toThrow(/stopped after .* GiB of zeros/);
	});

	it("every program that works on the disk is preceded by a read of the drive list (M-g)", async () => {
		// a SATA disk with hdparm (set-pass, erase, disable, -I after a failure), then the discards and the zero fill; and an NVMe one
		for (const bus of ["sata", "nvme"] as const) {
			const events: string[] = [];
			const r = rig({
				drives: [drive({ bus }), newDisk()],
				exec: (c) => {
					if (c.args[0] === "id-ctrl")
						return { code: 0, stdout: NVME_IDCTRL(0x6, 0x4, 0x2) };
					if (c.file.endsWith("hdparm") && c.args[0] === "-I")
						return { code: 0, stdout: hdparm({}) };
					// everything fails except the zero fill, so that every method is tried
					return c.file === "/usr/bin/dd" ||
						c.file.endsWith("wipefs") ||
						c.file.endsWith("efibootmgr")
						? undefined
						: { code: 1 };
				},
			});
			const reads = r.deps.readDrives;
			r.deps.readDrives = async () => {
				events.push("read");
				return reads();
			};
			const exec = r.deps.exec;
			r.deps.exec = async (c) => {
				events.push(`${c.file.split("/").pop()} ${c.args[0] ?? ""}`);
				return exec(c);
			};
			await erase(r);
			const planReads = new Set(["nvme id-ctrl", "hdparm -I"]);
			let planDone = false;
			events.forEach((e, i) => {
				if (e === "read" || /^(tee|sync|mv|efibootmgr)/.test(e)) return;
				// the plan's two reads come before the first destructive call and are not guarded
				if (!planDone && planReads.has(e)) {
					planDone = true;
					return;
				}
				expect(events[i - 1], `${bus}: ${e}`).toBe("read");
			});
		}
	});

	describe("what a failed program said reaches the job (M12)", () => {
		const failing = (stderr: string, stdout = "") =>
			rig({
				exec: (c) =>
					c.file.endsWith("blkdiscard")
						? { code: 1, stdout, stderr }
						: undefined,
			});

		it("success after failures: the note names each failed method with exit code and last line", async () => {
			const r = failing(
				"blkdiscard: /dev/sda: BLKSECDISCARD ioctl failed: Operation not supported\n",
			);
			const out = await erase(r);
			expect(out.method).toBe("zero-fill");
			expect(out.note).toContain(
				"exit 1: blkdiscard: /dev/sda: BLKSECDISCARD ioctl failed: Operation not supported",
			);
		});

		it("every method failed: the error carries the lines and says the erase can be run again", async () => {
			const r = rig({
				exec: (c) =>
					c.file.endsWith("blkdiscard") || c.file === "/usr/bin/dd"
						? { code: 1, stderr: `${c.file.split("/").pop()}: no luck\n` }
						: undefined,
			});
			await expect(erase(r)).rejects.toThrow(
				/blkdiscard: no luck.*dd: no luck.*run again from the page/s,
			);
		});

		it("wipefs failing says why", async () => {
			const r = rig({
				exec: (c) =>
					c.file.endsWith("wipefs")
						? {
								code: 1,
								stderr:
									"wipefs: error: /dev/sda: probing initialization failed\n",
							}
						: undefined,
			});
			await expect(erase(r)).rejects.toThrow(
				/signatures could not be cleared \(exit 1: wipefs: error: .*probing initialization failed\)/,
			);
		});

		it("a secret in the output, and the temporary ATA word, are not shown", async () => {
			const r = failing(
				"failed to use token=abcd1234efgh5678 for neod\npassword=hunter2hunter2 neod /dev/sda\n",
			);
			const out = await erase(r);
			expect(out.note).not.toContain("hunter2");
			expect(out.note).not.toContain("abcd1234");
			expect(out.note).not.toMatch(/\bneod\b(?! old disk)/);
			expect(out.note).toContain("[redacted]");
		});

		it("only the last line, cut to one short line; control characters go", async () => {
			const r = failing(`first line\n\n${"x".repeat(300)}\u0007bell\n`);
			const out = await erase(r);
			expect(out.note).not.toContain("first line");
			expect(out.note).not.toContain("\u0007");
			expect(out.note.length).toBeLessThanOrEqual(400);
		});

		it("the output of stdout is used when the program printed nothing on stderr", async () => {
			const r = failing("", "hdparm: device busy\n");
			const out = await erase(r);
			expect(out.note).toContain("exit 1: hdparm: device busy");
		});

		it("failureOf: exit code alone, no exit code, redaction", () => {
			expect(failureOf({ code: 2, stdout: "" })).toBe("exit 2");
			expect(failureOf({ code: null, stdout: "" })).toBe("no exit code");
			expect(failureOf({ code: 1, stdout: "", stderr: "bad\n" })).toBe(
				"exit 1: bad",
			);
		});
	});

	it("the record keeps the new fields in its text, and reads them back", () => {
		const text = recordText(
			keptRecord({
				eraseStartedAt: T0,
				eraseDriveId: "old-id",
				ataPasswordSet: "neod",
			}),
		);
		expect(text).toContain(`"eraseStartedAt": ${T0},`);
		expect(text).toContain('"eraseDriveId": "old-id",');
		const parsed = SystemMoveRecord.safeParse(JSON.parse(text));
		expect(parsed.success).toBe(true);
		expect(parsed.success && parsed.data.eraseDriveId).toBe("old-id");
	});
});

describe("the NVMe programs as nvme-cli 2.13 (Debian 13) takes them", () => {
	const nvmeDrive = () => drive({ bus: "nvme", path: "/dev/sda" });
	const nvme = (
		idctrl: string,
		exec: (
			call: ExecCall,
		) => { code: number; stdout?: string } | undefined = () => undefined,
	) =>
		rig({
			drives: [nvmeDrive(), newDisk()],
			exec: (call) =>
				call.args[0] === "id-ctrl" ? { code: 0, stdout: idctrl } : exec(call),
		});
	/** `nvme sanitize-log <dev> --output-format=json` of 2.13: under the device's name, the status as text. */
	const log213 = (status: string) =>
		JSON.stringify({
			sda: {
				sprog: 65535,
				sstat: { global_erased: 1, no_cmplted_passes: 0, status },
				cdw10_info: 2,
			},
		});

	it("no program is told to go on with a disk that is in use, and `sanitize` gets no option it does not have", async () => {
		const r = nvme(NVME_IDCTRL(0x6, 0x4, 0x2), (c) =>
			c.args[0] === "sanitize-log"
				? {
						code: 0,
						stdout: log213("(3) Most Recent Sanitize Command Failed."),
					}
				: c.args[0] === "format"
					? { code: 1 }
					: undefined,
		);
		await erase(r);
		const sent = r.events.filter((e) => /^nvme (format|sanitize) /.test(e));
		expect(sent).toEqual([
			"nvme format /dev/sda --ses=1",
			"nvme format /dev/sda --ses=2",
			"nvme sanitize /dev/sda --sanact=2",
		]);
	});

	it("a sanitize is followed by the log as 2.13 writes it", async () => {
		let polls = 0;
		const r = nvme(NVME_IDCTRL(0, 0, 0x2), (c) => {
			if (c.args[0] !== "sanitize-log") return undefined;
			polls += 1;
			return {
				code: 0,
				stdout: log213(
					polls < 5
						? "(2) Sanitize in Progress."
						: "(1) Most Recent Sanitize Command Completed Successfully.",
				),
			};
		});
		const out = await erase(r);
		expect(out.method).toBe("nvme-sanitize");
		expect(polls).toBe(5);
		expect(r.events.some((e) => /^(blkdiscard|dd )/.test(e))).toBe(false);
	});

	it("sanitizeState reads the entry of the device it asked for, and no other", () => {
		expect(sanitizeState(log213("(2) Sanitize in Progress."), "sda")).toBe(
			"running",
		);
		expect(sanitizeState(log213("(4) Done, not deallocated."), "sda")).toBe(
			"done",
		);
		expect(
			sanitizeState(log213("(3) Most Recent Sanitize Command Failed."), "sda"),
		).toBe("failed");
		expect(
			sanitizeState(log213("(0) Never been sanitized."), "sda"),
		).toBeNull();
		expect(sanitizeState(log213("(1) Completed."), "nvme1n1")).toBeNull();
	});

	it.each([
		["a drive with room for more namespaces", NVME_IDCTRL(0x6, 0x5, 0x2, 32)],
		[
			"a drive that does not say how many",
			JSON.stringify({ oacs: 0x6, fna: 0x6, sanicap: 0x2 }),
		],
	])(
		"%s is not formatted or sanitized as a whole: the old disk alone is discarded",
		async (_name, idctrl) => {
			const r = nvme(idctrl);
			const out = await erase(r);
			expect(out.method).toBe("blkdiscard-secure");
			expect(r.events.some((e) => /^nvme (format|sanitize)/.test(e))).toBe(
				false,
			);
			expect(out.note).toMatch(/more than one namespace/);
		},
	);

	it("a Format that reaches one namespace only is still used on such a drive, a sanitize is not", async () => {
		const r = nvme(NVME_IDCTRL(0x6, 0x4, 0x2, 32));
		const plan = await r.module.ops["system-move.erase-plan"](ARGS);
		expect(plan.methods.filter((m) => m.startsWith("nvme-"))).toEqual([
			"nvme-format-user",
			"nvme-format-crypto",
		]);
		expect(plan.note).toMatch(/more than one namespace/);
	});

	// `dd`, `hdparm` and `nvme sanitize` open a disk that is in use without a word: the check before each of them has to see it
	it.each([
		["used as swap", "swap"],
		["a physical volume of LVM", "lvm"],
		["a member of a RAID array", "raid"],
		["holding an open encrypted volume", "luks"],
	] as const)(
		"a disk that is %s by the time of the program is not written to",
		async (_name, use) => {
			const r = nvme(NVME_IDCTRL(0, 0, 0x2));
			let reads = 0;
			r.deps.readDrives = async () => {
				reads += 1;
				return {
					list: {
						drives: [
							drive({
								bus: "nvme",
								path: "/dev/sda",
								...(reads > 2 ? { use: ["old-system", use] } : {}),
							}),
							newDisk(),
						],
						at: T0,
					},
					facts: FACTS,
				};
			};
			await expect(erase(r)).rejects.toThrow(/it is in use now/);
			expect(
				r.events.some((e) => /^(nvme sanitize|blkdiscard|dd |wipefs)/.test(e)),
			).toBe(false);
		},
	);
});

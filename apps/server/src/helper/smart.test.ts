import { readFileSync } from "node:fs";
import { DriveReading } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { type DrivesDeps, readDrives } from "./drives.js";
import type { ChildCall } from "./limits.js";
import { createOps, defaultOpsDeps, runOp } from "./ops.js";
import {
	createSmartModule,
	defaultSmartDeps,
	SMARTCTL,
	type SmartDeps,
} from "./smart.js";

// `drive.health` with a made-up host: lsblk and the files are text, `run` records the argv of systemd-run and answers what a test
// says. Nothing here runs a program.

const fixture = (name: string): string =>
	readFileSync(
		new URL(`../disk/health/__fixtures__/${name}.json`, import.meta.url),
		"utf8",
	);

const disk = (kname: string, over: object = {}) => ({
	name: kname,
	kname,
	path: `/dev/${kname}`,
	type: "disk",
	size: 500e9,
	rm: false,
	ro: false,
	hotplug: false,
	mountpoints: [null],
	...over,
});

const LSBLK = JSON.stringify({
	blockdevices: [
		disk("sda", { tran: "sata", model: "Example SSD", serial: "SERIALSATA1" }),
		disk("nvme0n1", {
			tran: "nvme",
			model: "Example NVMe",
			serial: "SERIALNVME1",
		}),
		disk("sdb", { tran: "usb", model: "Example USB", serial: "SERIALUSB1" }),
		disk("sdc", { tran: "sas", model: "Example SAS", serial: "SERIALSAS1" }),
		disk("vda", { tran: "virtio" }),
		disk("mmcblk0", { model: "Example card" }),
		disk("loop7", { type: "loop", model: "loop" }),
		// a name that is a plain name and a path that is none
		disk("sdx", { path: "/dev/..", model: "Example path" }),
	],
});

const drivesDeps: DrivesDeps = {
	run: async () => ({ code: 0, stdout: LSBLK }),
	readText: async (path) =>
		path.endsWith("mountinfo") ? "1 1 8:1 / / rw - ext4 /dev/sda1 rw" : "",
	listDir: async () => null,
	now: () => 1,
	allowLoop: async () => true,
};

async function idOf(device: string): Promise<string> {
	const { list } = await readDrives(drivesDeps);
	const found = list.drives.find(
		(d) => d.path === device || d.path === `/dev/${device}`,
	);
	if (!found) throw new Error(`no drive ${device}`);
	return found.id;
}

type Answer =
	| { code: number; stdout: string }
	| Error
	| (() => Promise<{ code: number; stdout: string }>);

function host(answers: Answer[] = [], over: Partial<SmartDeps> = {}) {
	const calls: ChildCall[] = [];
	const clock = { now: 0 };
	const deps: SmartDeps = {
		drives: drivesDeps,
		run: async (call) => {
			calls.push(call);
			const answer = answers.shift() ?? {
				code: 0,
				stdout: fixture("sata-ssd-old"),
			};
			if (answer instanceof Error) throw answer;
			return typeof answer === "function" ? answer() : answer;
		},
		systemdRun: "/usr/bin/systemd-run",
		smartctl: SMARTCTL,
		exists: async () => true,
		now: () => 1234,
		monotonic: () => clock.now,
		...over,
	};
	const ops = createSmartModule(deps).ops;
	const health = async (device: string) =>
		DriveReading.parse(
			await ops["drive.health"]?.({ driveId: await idOf(device) }),
		);
	return { calls, clock, health, ops };
}

/** What smartctl was given: the argv after `--`. */
const smartctl = (call: ChildCall | undefined): string[] =>
	call?.args.slice(call.args.indexOf("--") + 1) ?? [];
const properties = (call: ChildCall | undefined): string[] =>
	(call?.args ?? [])
		.filter((a) => a.startsWith("--property="))
		.map((a) => a.slice("--property=".length));

describe("the command", () => {
	it("is one transient unit with that device, two capabilities and nothing else", async () => {
		const { calls, health } = host();
		await health("sda");
		expect(calls).toHaveLength(1);
		const [call] = calls;
		expect(call?.file).toBe("/usr/bin/systemd-run");
		expect(call?.args.slice(0, 5)).toEqual([
			"--no-ask-password",
			"--quiet",
			"--wait",
			"--pipe",
			"--collect",
		]);
		expect(call?.args[5]).toMatch(
			/^--unit=neo-smart-[0-9a-f]{10}-[0-9a-z]+-1$/,
		);
		expect(call?.args[6]).toBe("--description=neod drive health");
		expect(properties(call)).toEqual([
			"NoNewPrivileges=yes",
			"PrivateNetwork=yes",
			"PrivateTmp=yes",
			"ProtectHome=yes",
			"ProtectSystem=strict",
			"DevicePolicy=closed",
			"DeviceAllow=/dev/sda rw",
			"CapabilityBoundingSet=CAP_SYS_RAWIO CAP_SYS_ADMIN",
			"RuntimeMaxSec=25",
		]);
		expect(call?.timeoutMs).toBe(30_000);
		expect(call?.maxOutputBytes).toBe(1024 * 1024);
		// the id (and the serial number in it) is in no argument
		expect(call?.args.join(" ")).not.toContain("SERIAL");
	});

	it.each([
		[
			"sda",
			[
				"--json=c",
				"-d",
				"sat",
				"--nocheck=standby,3",
				"-a",
				"-l",
				"devstat",
				"/dev/sda",
			],
		],
		["nvme0n1", ["--json=c", "-d", "nvme", "-a", "/dev/nvme0n1"]],
		["sdb", ["--json=c", "--nocheck=standby,3", "-a", "/dev/sdb"]],
		["sdc", ["--json=c", "--nocheck=standby,3", "-a", "/dev/sdc"]],
	])("of %s is exact", async (device, args) => {
		const { calls, health } = host();
		await health(device);
		expect(smartctl(calls[0])).toEqual([SMARTCTL, ...args]);
		expect(properties(calls[0])).toContain(`DeviceAllow=/dev/${device} rw`);
	});
});

describe("what runs nothing", () => {
	it("an id that is not in the helper's own list", async () => {
		const { calls, ops } = host();
		for (const driveId of ["nothing", "Example_SSD-SERIALSATA2-500000000000"])
			await expect(ops["drive.health"]?.({ driveId })).rejects.toMatchObject({
				code: "NOT_FOUND",
				message: expect.not.stringContaining("SERIAL"),
			});
		expect(calls).toHaveLength(0);
	});

	it("a drive whose path is not a plain device", async () => {
		const { calls, health } = host();
		await expect(health("/dev/..")).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	it.each(["vda", "mmcblk0", "loop7"])(
		"%s is a virtual disk for this: unsupported",
		async (device) => {
			const { calls, health } = host();
			expect(await health(device)).toMatchObject({
				state: "unsupported",
				reason: "virtual",
			});
			expect(calls).toHaveLength(0);
		},
	);

	it("without smartmontools", async () => {
		const asked: string[] = [];
		const { calls, health } = host([], {
			exists: async (path) => {
				asked.push(path);
				return false;
			},
		});
		expect(await health("sda")).toMatchObject({ state: "no-tool", at: 1234 });
		expect(asked).toEqual(["/usr/sbin/smartctl"]);
		expect(calls).toHaveLength(0);
	});

	it("an argument besides the drive id is refused by the operation's schema", async () => {
		const ran: ChildCall[] = [];
		const handlers = createOps({
			...defaultOpsDeps(() => "1"),
			smart: {
				...defaultSmartDeps(drivesDeps),
				run: async (call) => {
					ran.push(call);
					return { code: 0, stdout: "{}" };
				},
				exists: async () => true,
			},
		});
		for (const extra of [{ path: "/dev/sda" }, { wake: true }, { type: "sat" }])
			await expect(
				runOp(handlers, "drive.health", {
					driveId: await idOf("sda"),
					...extra,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			runOp(handlers, "drive.health", { driveId: "/dev/sda" }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(ran).toHaveLength(0);
	});
});

/** smartctl 7.4 when CHECK POWER MODE failed: the word "SLEEP" and the status of `--nocheck`. */
const couldNotAsk = {
	code: 3,
	stdout: JSON.stringify({
		smartctl: {
			messages: [{ string: "Device is in SLEEP mode, exit(3)" }],
			exit_status: 3,
		},
	}),
};

describe("the answer", () => {
	it("is the reduced reading, without the serial number smartctl prints", async () => {
		const printed = JSON.stringify({
			...JSON.parse(fixture("sata-ssd-old")),
			serial_number: "SERIALSATA1",
			wwn: { naa: 5 },
		});
		const { health } = host([{ code: 0, stdout: printed }]);
		const reading = await health("sda");
		expect(reading).toMatchObject({ state: "ok", wearPercent: 6, at: 1234 });
		expect(JSON.stringify(reading)).not.toMatch(
			/SERIAL|wwn|Example|EXAMPLE|\/dev/,
		);
	});

	it("a disk in standby is asleep, one that could not be asked is not; an NVMe drive is never asleep", async () => {
		const { health } = host([
			{ code: 3, stdout: fixture("handmade-standby") },
			couldNotAsk,
			{ code: 3, stdout: fixture("handmade-standby") },
		]);
		expect(await health("sda")).toMatchObject({ state: "asleep" });
		expect(await health("sda")).toMatchObject({
			state: "failed",
			reason: "error",
		});
		expect(await health("nvme0n1")).toMatchObject({
			state: "failed",
			reason: "error",
		});
	});

	it("a program that could not be run or printed too much is a failure; one that used up its time is a timeout", async () => {
		const bad = new Error("smartctl printed too much SERIALSATA1");
		const { health, clock } = host([
			bad,
			async () => {
				clock.now += 25_000;
				throw bad;
			},
			async () => {
				clock.now += 25_200;
				return { code: 1, stdout: "" };
			},
		]);
		const first = await health("sda");
		expect(first).toMatchObject({ state: "failed", reason: "error" });
		expect(JSON.stringify(first)).not.toContain("SERIAL");
		expect(await health("sda")).toMatchObject({ reason: "timeout" });
		expect(await health("sda")).toMatchObject({ reason: "timeout" });
	});

	it("one run per drive at a time", async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { calls, health } = host([
			async () => {
				await held;
				return { code: 0, stdout: fixture("sata-ssd-old") };
			},
		]);
		const first = health("sda");
		await new Promise((resolve) => setTimeout(resolve, 10));
		await expect(health("sda")).rejects.toMatchObject({ code: "CONFLICT" });
		// another drive is not held back
		expect(await health("sdc")).toMatchObject({ state: "ok" });
		release();
		expect(await first).toMatchObject({ state: "ok" });
		expect(await health("sda")).toMatchObject({ state: "ok" });
		expect(calls).toHaveLength(3);
	});
});

describe("a USB drive", () => {
	const unknown = { code: 1, stdout: fixture("handmade-usb-unknown") };
	const bridge = { code: 0, stdout: fixture("handmade-usb-bridge") };

	it("an adapter that answers is asked once", async () => {
		const { calls, health } = host([bridge]);
		expect(await health("sdb")).toMatchObject({ state: "ok" });
		expect(calls).toHaveLength(1);
	});

	it.each([
		["does not know", unknown],
		["cannot open", { code: 2, stdout: '{"smartctl":{"exit_status":2}}' }],
		["gives nothing for", { code: 1, stdout: "" }],
	])(
		"an adapter smartctl %s is asked once more with -d sat",
		async (_n, first) => {
			const { calls, health } = host([first, bridge]);
			expect(await health("sdb")).toMatchObject({ state: "ok" });
			expect(calls).toHaveLength(2);
			expect(smartctl(calls[1])).toEqual([
				SMARTCTL,
				"--json=c",
				"-d",
				"sat",
				"--nocheck=standby,3",
				"-a",
				"/dev/sdb",
			]);
		},
	);

	it("that answers neither way does not pass health data on", async () => {
		const { calls, health } = host([unknown, { code: 2, stdout: "" }]);
		expect(await health("sdb")).toMatchObject({
			state: "unsupported",
			reason: "usb-adapter",
		});
		expect(calls).toHaveLength(2);
	});

	it("an adapter that could not be asked for the power mode is asked once more with -d sat", async () => {
		const { calls, health } = host([couldNotAsk, bridge]);
		expect(await health("sdb")).toMatchObject({ state: "ok" });
		expect(calls).toHaveLength(2);
		expect(smartctl(calls[1])).toContain("--nocheck=standby,3");
	});

	it("asleep or too slow is not asked again", async () => {
		const { calls, clock, health } = host([
			{ code: 3, stdout: fixture("handmade-standby") },
			async () => {
				clock.now += 25_000;
				return { code: 1, stdout: "" };
			},
		]);
		expect(await health("sdb")).toMatchObject({ state: "asleep" });
		expect(await health("sdb")).toMatchObject({ reason: "timeout" });
		expect(calls).toHaveLength(2);
	});

	it("the second run has what is left of the call's time, or none", async () => {
		const { calls, clock, health } = host([
			async () => {
				clock.now += 40_000;
				return unknown;
			},
			bridge,
			async () => {
				clock.now += 47_000;
				return unknown;
			},
		]);
		// the times of the first run are made up, far over its limit: what counts here is the time gone since the call came in
		await health("sdb");
		expect(properties(calls[1])).toContain("RuntimeMaxSec=10");
		expect(calls[1]?.timeoutMs).toBe(15_000);
		expect(await health("sdb")).toMatchObject({
			state: "failed",
			reason: "timeout",
		});
		expect(calls).toHaveLength(3);
	});
});

describe("the name of the drive", () => {
	it("an answer of another drive that took the name meanwhile is not taken", async () => {
		let swapped = false;
		const { calls, ops } = host(
			[
				async () => {
					swapped = true;
					return { code: 0, stdout: fixture("sata-ssd-old") };
				},
			],
			{
				drives: {
					...drivesDeps,
					run: async () => ({
						code: 0,
						stdout: swapped
							? LSBLK.replace("SERIALSATA1", "SERIALOTHER1")
							: LSBLK,
					}),
				},
			},
		);
		await expect(
			ops["drive.health"]?.({ driveId: await idOf("sda") }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(calls).toHaveLength(1);
	});
});

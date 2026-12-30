import {
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { OpsFacts, opsServicesOf, ROOT_RUN_RULES } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createMockOpsFacts } from "../mock/ops-facts.js";
import type { HostExec } from "../ports.js";
import { readOpsFacts, unitFactsOf } from "./ops-facts.js";

// what `systemctl show` of Debian 13 answers (systemd 257), for a service, a socket and a unit that is not installed
const RECORDED = `Id=neo-caddy.service
LoadState=loaded
ActiveState=active
SubState=running
Result=success
UnitFileState=enabled
NRestarts=2
ExecMainStatus=0
ActiveEnterTimestamp=@1767000060
StateChangeTimestamp=@1767000061
MemoryCurrent=42991616

Id=neo-helper.socket
LoadState=loaded
ActiveState=active
SubState=listening
Result=success
UnitFileState=enabled
ActiveEnterTimestamp=@1767000050
StateChangeTimestamp=@1767000050
MemoryCurrent=[not set]

Id=neo-dns-ts.service
LoadState=not-found
ActiveState=inactive
SubState=dead
Result=success
UnitFileState=
NRestarts=0
ExecMainStatus=0
ActiveEnterTimestamp=
StateChangeTimestamp=
MemoryCurrent=18446744073709551615
`;

describe("the states of units", () => {
	test("a recorded answer", () => {
		const units = [
			"neo-dns-ts.service",
			"neo-caddy.service",
			"neo-helper.socket",
		];
		expect(unitFactsOf(RECORDED, units)).toEqual([
			{
				unit: "neo-dns-ts.service",
				load: "not-found",
				active: "inactive",
				sub: "dead",
				result: "success",
				enabled: "",
				restarts: 0,
				exitStatus: 0,
				activeSince: null,
				changedAt: null,
				memoryBytes: null,
			},
			{
				unit: "neo-caddy.service",
				load: "loaded",
				active: "active",
				sub: "running",
				result: "success",
				enabled: "enabled",
				restarts: 2,
				exitStatus: 0,
				activeSince: 1_767_000_060_000,
				changedAt: 1_767_000_061_000,
				memoryBytes: 42_991_616,
			},
			{
				unit: "neo-helper.socket",
				load: "loaded",
				active: "active",
				sub: "listening",
				result: "success",
				enabled: "enabled",
				restarts: null,
				exitStatus: null,
				activeSince: 1_767_000_050_000,
				changedAt: 1_767_000_050_000,
				memoryBytes: null,
			},
		]);
	});

	test("an answer without one of the units is no answer", () => {
		expect(unitFactsOf(RECORDED, ["neo.service"])).toBeNull();
		expect(unitFactsOf("", ["neo.service"])).toBeNull();
	});
});

describe("the facts of a computer", () => {
	let root: string;
	const put = (path: string, text = "") => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		writeFileSync(join(root, path), text);
	};
	const link = (path: string, to: string) => {
		mkdirSync(dirname(join(root, path)), { recursive: true });
		mkdirSync(join(root, to), { recursive: true });
		symlinkSync(join(root, to), join(root, path));
	};
	const mounted = (device: string, source: string) =>
		put(
			"proc/self/mountinfo",
			`22 1 0:21 / /proc rw - proc proc rw\n30 1 ${device} / / rw,relatime shared:1 - ext4 ${source} rw\n`,
		);
	/** A block device: its number, its folder below `sys/devices`, and what it is built of. */
	const block = (
		name: string,
		number: string,
		o: { uuid?: string; on?: string[]; parent?: string } = {},
	) => {
		const dir = `sys/devices/${o.parent ? `${o.parent}/` : ""}${name}`;
		link(`sys/dev/block/${number}`, dir);
		link(`sys/class/block/${name}`, dir);
		if (o.parent) put(`${dir}/partition`, "1\n");
		if (o.uuid) put(`${dir}/dm/uuid`, `${o.uuid}\n`);
		for (const s of o.on ?? []) put(`${dir}/slaves/${s}/x`);
	};
	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "neo-ops-facts-"));
		put(
			"proc/sys/kernel/random/boot_id",
			"0f0e0d0c-0b0a-4908-8706-050403020100\n",
		);
		put("proc/stat", "cpu  1 2 3\nbtime 1767000000\nprocesses 9\n");
		mounted("259:2", "/dev/nvme0n1p2");
		block("nvme0n1", "259:0");
		block("nvme0n1p2", "259:2", { parent: "nvme0n1" });
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	const answering =
		(over: Partial<Record<string, string>> = {}): HostExec =>
		async (file, args) => {
			if (file === "systemd-detect-virt")
				return { code: 1, stdout: "none\n", stderr: "" };
			expect(file).toBe("systemctl");
			const names = args.slice(args.indexOf("--") + 1);
			return {
				code: 0,
				stderr: "",
				stdout: names
					.filter((n) => !n.endsWith("*"))
					.map(
						(n) =>
							`Id=${n}\nLoadState=loaded\nActiveState=${over[n] ?? "inactive"}\nSubState=x`,
					)
					.join("\n\n"),
			};
		};

	test("a plain host", async () => {
		const facts = await readOpsFacts("panel", {
			root,
			exec: answering({ "neo-update.service": "active" }),
			now: () => 5,
		});
		expect(OpsFacts.parse(facts)).toEqual(facts);
		expect(facts).toMatchObject({
			at: 5,
			bootId: "0f0e0d0c-0b0a-4908-8706-050403020100",
			startedAt: 1_767_000_000_000,
			virtual: false,
			runs: [{ unit: "neo-update.service", scope: "host" }],
			terminals: 0,
			rootEncrypted: false,
		});
		expect(facts.units?.map((u) => u.unit)).toEqual(
			opsServicesOf("panel").flatMap((r) => r.units),
		);
	});

	test("asks systemd for fixed names and changes nothing", async () => {
		const calls: string[][] = [];
		await readOpsFacts("worker", {
			root,
			exec: async (file, args) => {
				calls.push([file, ...args]);
				return { code: 1, stdout: "", stderr: "" };
			},
		});
		expect(calls.map((c) => c[0]).sort()).toEqual([
			"systemctl",
			"systemctl",
			"systemd-detect-virt",
		]);
		for (const call of calls.filter((c) => c[0] === "systemctl"))
			expect(call[3]).toBe("show");
		const named = calls.flatMap((c) =>
			c.includes("--") ? c.slice(c.indexOf("--") + 1) : [],
		);
		expect(named.sort()).toEqual(
			[
				...opsServicesOf("worker").flatMap((r) => r.units),
				...ROOT_RUN_RULES.map((r) => r.unit),
			].sort(),
		);
	});

	test("what cannot be read is null, never a guess", async () => {
		const facts = await readOpsFacts("worker", {
			root: join(root, "nowhere"),
			exec: async () => {
				throw new Error("no such program");
			},
			now: () => 5,
		});
		expect(facts).toEqual({
			at: 5,
			bootId: null,
			startedAt: null,
			virtual: null,
			units: null,
			runs: null,
			terminals: null,
			rootEncrypted: null,
		});
	});

	test("the shells of tmux are counted, whoever opened them", async () => {
		const process = (pid: number, name: string, parent: number) =>
			put(`proc/${pid}/stat`, `${pid} (${name}) S ${parent} 1 1 0`);
		process(100, "tmux: server", 1);
		process(101, "bash", 100);
		process(102, "a) S 100 (b", 100);
		process(103, "vim", 101);
		process(200, "tmux: server", 1);
		process(201, "zsh", 200);
		process(300, "tmux: client", 101);
		const facts = await readOpsFacts("worker", { root, exec: answering() });
		expect(facts.terminals).toBe(3);
	});

	const encrypted = async () =>
		(await readOpsFacts("worker", { root, exec: answering() })).rootEncrypted;

	test("LVM on a LUKS volume is encrypted", async () => {
		mounted("254:1", "/dev/mapper/vg-root");
		block("dm-1", "254:1", { uuid: "LVM-abc", on: ["dm-0"] });
		block("dm-0", "254:0", {
			uuid: "CRYPT-LUKS2-0123-neo-root",
			on: ["nvme0n1p2"],
		});
		expect(await encrypted()).toBe(true);
	});

	test("LVM on a plain partition is not", async () => {
		mounted("254:1", "/dev/mapper/vg-root");
		block("dm-1", "254:1", { uuid: "LVM-abc", on: ["nvme0n1p2"] });
		expect(await encrypted()).toBe(false);
	});

	test("a partition of an array on LUKS is", async () => {
		mounted("259:9", "/dev/md0p1");
		block("dm-0", "254:0", { uuid: "CRYPT-LUKS1-0123-x" });
		block("md0", "9:0", { on: ["dm-0"] });
		block("md0p1", "259:9", { parent: "md0" });
		expect(await encrypted()).toBe(true);
	});

	test("a device that is not there, or a root without one, is not known", async () => {
		mounted("7:7", "/dev/gone");
		expect(await encrypted()).toBeNull();
		mounted("0:33", "overlay");
		expect(await encrypted()).toBeNull();
		mounted("254:1", "/dev/mapper/vg-root");
		block("dm-1", "254:1", { uuid: "LVM-abc", on: ["dm-0"] });
		expect(await encrypted()).toBeNull();
	});

	test("btrfs is found by its source", async () => {
		mounted("0:33", "/dev/dm-0");
		block("dm-0", "254:0", { uuid: "CRYPT-LUKS2-0123-x" });
		put("dev/dm-0");
		expect(await encrypted()).toBe(true);
	});
});

test("the mock answers in the same shape", async () => {
	for (const role of ["panel", "worker"] as const) {
		const facts = await createMockOpsFacts({
			role,
			units: () => ({ "tailscaled.service": { active: "failed" } }),
		})();
		expect(OpsFacts.parse(facts)).toEqual(facts);
		expect(
			facts.units?.find((u) => u.unit === "tailscaled.service")?.active,
		).toBe("failed");
	}
});

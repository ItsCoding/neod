import { readFileSync } from "node:fs";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HostExec, VmDriver } from "../ports.js";
import { createDomains } from "./domains.js";
import { createSnapshots, parseSnapshotXml } from "./snapshots.js";
import { createVirsh } from "./virsh.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

type Reply = { code?: number; stdout?: string; stderr?: string };

function rig(
	table: Record<string, Reply>,
	opts: {
		domstate?: string;
		xml?: string;
		tpmLive?: boolean;
		timing?: Parameters<typeof createSnapshots>[3];
		media?: Parameters<typeof createSnapshots>[4];
		notify?: Parameters<typeof createSnapshots>[5];
	} = {},
) {
	const calls: string[][] = [];
	const inputs: string[] = [];
	const base: Record<string, Reply> = {
		"dumpxml --domain fx-linux --inactive": {
			stdout: opts.xml ?? fixture("dumpxml-linux-uefi.xml"),
		},
		"define --file /dev/stdin": {},
		"domstate --domain fx-linux --reason": {
			stdout: `${opts.domstate ?? "shut off (unknown)"}\n`,
		},
		"dumpxml --domain fx-linux": {
			stdout: opts.xml ?? fixture("dumpxml-linux-uefi.xml"),
		},
		"dominfo --domain fx-linux": { stdout: "Autostart: disable\n" },
		"vol-info --pool neo-vms --vol fx-linux-disk0.qcow2 --bytes": {
			stdout: "Capacity: 100 bytes\nAllocation: 10 bytes\n",
		},
		"domblkinfo --domain fx-linux --device vda": {
			stdout: "Capacity: 100\nAllocation: 10\n",
		},
		"domblkinfo --domain fx-linux --device sda": {
			stdout: "Capacity: 0\nAllocation: 0\n",
		},
		"snapshot-list --domain fx-linux --name --external": { stdout: "" },
		"snapshot-list --domain fx-linux --name": { stdout: "" },
		...table,
	};
	const exec: HostExec = async (_file, args, execOpts) => {
		const argv = args.slice(2);
		calls.push(argv);
		if (execOpts?.input !== undefined) inputs.push(execOpts.input);
		const hit = base[argv.join(" ")];
		if (!hit)
			return {
				code: 1,
				stdout: "",
				stderr: `error: unscripted: ${argv.join(" ")}`,
			};
		return {
			code: hit.code ?? 0,
			stdout: hit.stdout ?? "",
			stderr: hit.stderr ?? "",
		};
	};
	const virsh = createVirsh(exec);
	const domains = createDomains(virsh);
	return {
		calls,
		inputs,
		snapshots: createSnapshots(
			virsh,
			domains,
			{ tpmLiveSnapshots: opts.tpmLive ?? false },
			opts.timing,
			opts.media,
			opts.notify,
		),
	};
}

const LIST = "snapshot-list --domain fx-linux --name --topological";
const CURRENT = "snapshot-current --domain fx-linux --name";
const dump = (name: string) =>
	`snapshot-dumpxml --domain fx-linux --snapshotname ${name}`;

describe("parseSnapshotXml", () => {
	test("an offline snapshot with a multi-line description", () => {
		expect(
			parseSnapshotXml(fixture("snapshot-dumpxml-offline.xml"), "hot"),
		).toEqual({
			name: "before-upgrade",
			description: "Before the upgrade\nsecond line",
			createdAt: 1793329996000,
			state: "shutoff",
			includesMemory: false,
			kind: "internal",
			parent: null,
			current: false,
			sizeBytes: null,
			memoryBytes: null,
		});
	});

	test("a live snapshot carries the memory and names its parent", () => {
		const snapshot = parseSnapshotXml(
			fixture("snapshot-dumpxml-running.xml"),
			"hot",
		);
		expect(snapshot).toMatchObject({
			name: "hot",
			description: "taken live",
			state: "running",
			includesMemory: true,
			kind: "internal",
			parent: "before-upgrade",
			current: true,
		});
	});

	test("an external snapshot is recognised", () => {
		const xml = fixture("snapshot-dumpxml-offline.xml").replace(
			"<disk name='vda' snapshot='internal'/>",
			"<disk name='vda' snapshot='external'><source file='/x/y'/></disk>",
		);
		expect(parseSnapshotXml(xml, null).kind).toBe("external");
	});

	test("text that looks like markup stays text", () => {
		const xml =
			"<domainsnapshot><name>a</name><description>it&apos;s &lt;b&gt;x&lt;/b&gt; &amp; $(touch y)</description><state>shutoff</state><creationTime>5</creationTime></domainsnapshot>";
		expect(parseSnapshotXml(xml, null).description).toBe(
			"it's <b>x</b> & $(touch y)",
		);
	});

	test("something that is not a snapshot is an INTERNAL error", () => {
		expect(() => parseSnapshotXml("<nothing/>", null)).toThrow(
			/without a name/,
		);
	});
});

describe("snapshots", () => {
	test("lists parents first, with the current one marked", async () => {
		const r = rig({
			[LIST]: { stdout: fixture("snapshot-list.txt") },
			[CURRENT]: { stdout: "hot\n\n" },
			[dump("before-upgrade")]: {
				stdout: fixture("snapshot-dumpxml-offline.xml"),
			},
			[dump("hot")]: { stdout: fixture("snapshot-dumpxml-running.xml") },
		});
		const list = await r.snapshots.snapshots("fx-linux");
		expect(list.map((s) => [s.name, s.current])).toEqual([
			["before-upgrade", false],
			["hot", true],
		]);
	});

	test("a machine without snapshots or a current one", async () => {
		const r = rig({
			[LIST]: { stdout: "\n" },
			[CURRENT]: {
				code: 1,
				stderr: "error: domain does not have a current snapshot\n",
			},
		});
		expect(await r.snapshots.snapshots("fx-linux")).toEqual([]);
	});

	test("a snapshot deleted between the list and the read is skipped", async () => {
		const r = rig({
			[LIST]: { stdout: fixture("snapshot-list.txt") },
			[CURRENT]: { stdout: "hot\n" },
			[dump("before-upgrade")]: {
				code: 1,
				stderr:
					"error: Domain snapshot not found: no domain snapshot with matching name 'before-upgrade'\n",
			},
			[dump("hot")]: { stdout: fixture("snapshot-dumpxml-running.xml") },
		});
		expect(
			(await r.snapshots.snapshots("fx-linux")).map((s) => s.name),
		).toEqual(["hot"]);
	});

	test("create: exact argv, then the snapshot is read back (no event follows)", async () => {
		const r = rig({
			[LIST]: { stdout: "\n" },
			"snapshot-create-as --domain fx-linux --name before-upgrade --description Before the upgrade\nsecond line --atomic":
				{},
			[CURRENT]: { stdout: "before-upgrade\n" },
			[dump("before-upgrade")]: {
				stdout: fixture("snapshot-dumpxml-offline.xml"),
			},
		});
		const made = await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "before-upgrade",
			description: "Before the upgrade\nsecond line",
			memory: false,
		});
		expect(made).toMatchObject({ name: "before-upgrade", current: true });
		expect(r.calls.map((c) => c[0])).toEqual([
			"domstate",
			"dumpxml",
			"dominfo",
			"vol-info",
			"snapshot-list",
			"snapshot-list",
			"snapshot-create-as",
			"snapshot-current",
			"snapshot-dumpxml",
		]);
	});

	test("an empty description leaves the option out", async () => {
		const r = rig({
			[LIST]: { stdout: "\n" },
			"snapshot-create-as --domain fx-linux --name s --atomic": {},
			[CURRENT]: { stdout: "s\n" },
			[dump("s")]: { stdout: fixture("snapshot-dumpxml-offline.xml") },
		});
		await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "s",
			description: "",
			memory: false,
		});
		expect(r.calls.some((c) => c.includes("--description"))).toBe(false);
	});

	test("a hostile description reaches virsh as one argv element", async () => {
		const description = "-x $(touch y) `z` 'q' \"d\" <b>&amp;";
		const r = rig({
			[LIST]: { stdout: "\n" },
			[`snapshot-create-as --domain fx-linux --name s --description ${description} --atomic`]:
				{},
			[CURRENT]: { stdout: "s\n" },
			[dump("s")]: { stdout: fixture("snapshot-dumpxml-offline.xml") },
		});
		await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "s",
			description,
			memory: false,
		});
		const create = r.calls.find((c) => c[0] === "snapshot-create-as");
		expect(create?.[create.indexOf("--description") + 1]).toBe(description);
	});

	test("a duplicate name is CONFLICT before anything is created", async () => {
		const r = rig({ [LIST]: { stdout: "same\n" } });
		await expect(
			r.snapshots.createSnapshot("fx-linux", {
				snapshot: "same",
				description: "",
				memory: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.calls.some((c) => c[0] === "snapshot-create-as")).toBe(false);
	});

	test("a running TPM machine is CONFLICT with the shut-down reason", async () => {
		const win = fixture("dumpxml-win11-tpm.xml").replaceAll(
			"type='raw'",
			"type='qcow2'",
		);
		const calls: string[][] = [];
		const exec: HostExec = async (_f, args) => {
			const argv = args.slice(2);
			calls.push(argv);
			const key = argv.join(" ");
			const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
			if (key.startsWith("domstate")) return ok("running (booted)\n");
			if (key.startsWith("dumpxml")) return ok(win);
			if (key.startsWith("dominfo")) return ok("Autostart: disable\n");
			if (key.startsWith("domblkinfo"))
				return ok("Capacity: 1\nAllocation: 1\n");
			if (key.startsWith("snapshot-list")) return ok("");
			return { code: 1, stdout: "", stderr: `error: unscripted ${key}` };
		};
		const virsh = createVirsh(exec);
		const snapshots = createSnapshots(virsh, createDomains(virsh), {
			tpmLiveSnapshots: false,
		});
		const name = /<name>(.*?)<\/name>/.exec(win)?.[1] ?? "";
		await expect(
			snapshots.createSnapshot(name, {
				snapshot: "nope",
				description: "",
				memory: true,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("Shut down"),
		});
		expect(calls.some((c) => c[0] === "snapshot-create-as")).toBe(false);
	});

	test("a machine with raw disks cannot be snapshotted", async () => {
		// A raw disk outside the machine pool: no overlay can be placed next to it.
		const raw = fixture("dumpxml-linux-uefi.xml")
			.replace(
				"<driver name='qemu' type='qcow2' discard='unmap'/>",
				"<driver name='qemu' type='raw' discard='unmap'/>",
			)
			.replace(
				"<source pool='neo-vms' volume='fx-linux-disk0.qcow2'/>",
				"<source file='/mnt/other/fx-linux-disk0.img'/>",
			)
			.replace("type='volume' device='disk'", "type='file' device='disk'");
		const r = rig({ [LIST]: { stdout: "\n" } }, { xml: raw });
		await expect(
			r.snapshots.createSnapshot("fx-linux", {
				snapshot: "s",
				description: "",
				memory: false,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: "Snapshots need qcow2 disks",
		});
	});

	test("revert and delete: exact argv", async () => {
		const r = rig({
			"snapshot-revert --domain fx-linux --snapshotname hot": {},
			"snapshot-delete --domain fx-linux --snapshotname hot": {},
		});
		await r.snapshots.revertSnapshot("fx-linux", "hot");
		await r.snapshots.deleteSnapshot("fx-linux", "hot");
		expect(r.calls.filter((c) => c[0] !== "snapshot-list")).toEqual([
			["snapshot-revert", "--domain", "fx-linux", "--snapshotname", "hot"],
			["snapshot-delete", "--domain", "fx-linux", "--snapshotname", "hot"],
		]);
	});

	test("an unknown snapshot is NOT_FOUND", async () => {
		const r = rig({
			"snapshot-revert --domain fx-linux --snapshotname nope": {
				code: 1,
				stderr:
					"error: Domain snapshot not found: no domain snapshot with matching name 'nope'\n",
			},
		});
		await expect(
			r.snapshots.revertSnapshot("fx-linux", "nope"),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
	});

	test.each(["-x", "../x", "a\nb", "x".repeat(64), "A", "a b", "a/b", "a;b"])(
		"a hostile snapshot name %j is INVALID without any command",
		async (hostile) => {
			const r = rig({});
			await expect(
				r.snapshots.createSnapshot("fx-linux", {
					snapshot: hostile,
					description: "",
					memory: false,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			await expect(
				r.snapshots.revertSnapshot("fx-linux", hostile),
			).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(
				r.snapshots.deleteSnapshot("fx-linux", hostile),
			).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(r.calls).toEqual([]);
		},
	);

	test.each(["\u0000", "a\u0085b", "x".repeat(501)])(
		"a hostile description %j is INVALID without any command",
		async (description) => {
			const r = rig({});
			await expect(
				r.snapshots.createSnapshot("fx-linux", {
					snapshot: "ok",
					description,
					memory: false,
				}),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(r.calls).toEqual([]);
		},
	);

	test("a hostile machine name is INVALID", async () => {
		const r = rig({});
		await expect(r.snapshots.snapshots("-x")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(r.calls).toEqual([]);
	});
});

describe("long snapshot operations (the 60 s default is far too short)", () => {
	const HOUR = 3_600_000;

	/** A fake libvirt whose commands can time out like an `execFile` that was killed. */
	function slowRig(script: {
		/** What the slow command does on its n-th call (0-based): a reply, or "timeout". */
		slow: Record<string, ("timeout" | Reply)[]>;
		/** Snapshot names libvirt lists after `n` list calls. */
		list: (listCalls: number) => string;
		current?: (currentCalls: number) => string;
		control?: string;
		/** `domcontrol` fails, as it does for a domain that is not running. */
		controlFails?: boolean;
		/** Whether the n-th `snapshot-dumpxml` works (default: always). */
		dumpWorks?: (dumpCalls: number) => boolean;
		/** The fake clock moves by this much on every probe question (a slow libvirtd). */
		probeCostMs?: number;
		state?: string;
	}) {
		const timeouts = new Map<string, number | undefined>();
		const slowCalls = new Map<string, number>();
		const probeTimeouts: (number | undefined)[] = [];
		let clock = 0;
		let listCalls = 0;
		let currentCalls = 0;
		let dumpCalls = 0;
		const sleeps: number[] = [];
		const exec: HostExec = async (_f, args, opts) => {
			const argv = args.slice(2);
			const key = argv.join(" ");
			const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
			const verb = argv[0] ?? "";
			if (!script.slow[verb] && clock > 0) {
				clock += script.probeCostMs ?? 0;
				probeTimeouts.push(opts?.timeoutMs);
			}
			if (script.slow[verb]) {
				timeouts.set(verb, opts?.timeoutMs);
				const n = slowCalls.get(verb) ?? 0;
				slowCalls.set(verb, n + 1);
				const step =
					script.slow[verb][Math.min(n, script.slow[verb].length - 1)];
				if (step === "timeout")
					throw new NeoError("UNAVAILABLE", "virsh did not finish in time");
				return {
					code: step?.code ?? 0,
					stdout: "",
					stderr: step?.stderr ?? "",
				};
			}
			if (key === "domstate --domain fx-linux --reason")
				return ok(script.state ?? "shut off (unknown)\n");
			if (key === "dumpxml --domain fx-linux")
				return ok(fixture("dumpxml-linux-uefi.xml"));
			if (key === "dominfo --domain fx-linux")
				return ok("Autostart: disable\n");
			if (key.startsWith("vol-info"))
				return ok("Capacity: 100\nAllocation: 10\n");
			if (key.startsWith("domblkinfo"))
				return ok("Capacity: 100\nAllocation: 10\n");
			if (verb === "snapshot-list")
				return argv.includes("--external") || argv.includes("--internal")
					? ok()
					: ok(script.list(listCalls++));
			if (verb === "snapshot-current")
				return ok(script.current?.(currentCalls++) ?? "");
			if (verb === "domcontrol")
				return script.controlFails
					? {
							code: 1,
							stdout: "",
							stderr: "error: Requested operation is not valid\n",
						}
					: ok(script.control ?? "ok\n");
			if (verb === "snapshot-dumpxml") {
				if (script.dumpWorks && !script.dumpWorks(dumpCalls++))
					return { code: 1, stdout: "", stderr: "error: no snapshot yet\n" };
				return ok(fixture("snapshot-dumpxml-offline.xml"));
			}
			return { code: 1, stdout: "", stderr: `error: unscripted ${key}` };
		};
		const virsh = createVirsh(exec);
		const snapshots = createSnapshots(
			virsh,
			createDomains(virsh),
			{ tpmLiveSnapshots: false },
			{
				settleMs: 60_000,
				pollMs: 5_000,
				sleep: async (ms) => {
					sleeps.push(ms);
					clock += ms;
				},
				now: () => clock,
				probeMs: 15_000,
			},
		);
		return { snapshots, timeouts, sleeps, slowCalls, probeTimeouts };
	}

	test("create, revert and delete run with a timeout of hours", async () => {
		const r = slowRig({
			slow: {
				"snapshot-create-as": [{}],
				"snapshot-revert": [{}],
				"snapshot-delete": [{}],
			},
			list: (n) => (n === 0 ? "\n" : "s\n"),
			current: () => "s\n",
		});
		await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "s",
			description: "",
			memory: false,
		});
		await r.snapshots.revertSnapshot("fx-linux", "s");
		await r.snapshots.deleteSnapshot("fx-linux", "s");
		for (const verb of [
			"snapshot-create-as",
			"snapshot-revert",
			"snapshot-delete",
		])
			expect(r.timeouts.get(verb)).toBeGreaterThanOrEqual(HOUR);
	});

	test("a create that was stopped on its timeout but finished in libvirt is a success, not a failure", async () => {
		const r = slowRig({
			slow: { "snapshot-create-as": ["timeout"] },
			// not listed at first, listed after libvirt finished
			list: (n) => (n <= 1 ? "\n" : "s\n"),
			current: () => "s\n",
		});
		const made = await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "s",
			description: "",
			memory: false,
		});
		expect(made.name).toBe("before-upgrade");
		// it asked again after waiting; virsh was not run a second time
		expect(r.sleeps.length).toBeGreaterThanOrEqual(1);
		expect(r.slowCalls.get("snapshot-create-as")).toBe(1);
	});

	test("a create that libvirt is still busy with is reported as such, never as a plain failure", async () => {
		const r = slowRig({
			slow: { "snapshot-create-as": ["timeout"] },
			list: () => "\n",
		});
		await expect(
			r.snapshots.createSnapshot("fx-linux", {
				snapshot: "s",
				description: "",
				memory: false,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("still taking the snapshot"),
		});
		expect(r.sleeps.length).toBeGreaterThan(1);
	});

	test("a create whose snapshot is listed while libvirt still has a job is not done yet", async () => {
		let controls = 0;
		const r = slowRig({
			slow: { "snapshot-create-as": ["timeout"] },
			// libvirt lists the snapshot before it has written it
			list: (n) => (n === 0 ? "\n" : "s\n"),
			current: () => "s\n",
			get control() {
				return controls++ < 3 ? "job\n" : "ok\n";
			},
		});
		await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "s",
			description: "",
			memory: false,
		});
		// it kept waiting while the job ran: three busy answers, then ok
		expect(controls).toBe(4);
	});

	test("a stopped machine has no job to ask about: a listed snapshot that cannot be read yet is not done (M-2)", async () => {
		let dumps = 0;
		const r = slowRig({
			slow: { "snapshot-create-as": ["timeout"] },
			list: (n) => (n === 0 ? "\n" : "s\n"),
			current: () => "s\n",
			controlFails: true,
			dumpWorks: (n) => {
				dumps = n + 1;
				return n >= 3;
			},
		});
		const made = await r.snapshots.createSnapshot("fx-linux", {
			snapshot: "s",
			description: "",
			memory: false,
		});
		expect(made.name).toBe("before-upgrade");
		// three questions failed while it was being written; it kept waiting, then read the snapshot once more
		expect(dumps).toBeGreaterThanOrEqual(4);
		expect(r.sleeps.length).toBeGreaterThanOrEqual(3);
	});

	test("a snapshot that stays listed with the guest paused for it is reported as still running", async () => {
		const r = slowRig({
			slow: { "snapshot-create-as": ["timeout"] },
			list: (n) => (n === 0 ? "\n" : "s\n"),
			control: "ok\n",
			state: "paused (snapshot)\n",
		});
		await expect(
			r.snapshots.createSnapshot("fx-linux", {
				snapshot: "s",
				description: "",
				memory: false,
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("still taking the snapshot"),
		});
	});

	test("the grace period is elapsed time: slow answers do not stretch it", async () => {
		// every question costs 20 s of the (fake) clock; 60 s of grace allow far fewer rounds than 12
		const r = slowRig({
			slow: { "snapshot-create-as": ["timeout"] },
			list: () => "\n",
			probeCostMs: 20_000,
		});
		await expect(
			r.snapshots.createSnapshot("fx-linux", {
				snapshot: "s",
				description: "",
				memory: false,
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.sleeps.length).toBeLessThanOrEqual(3);
		// and the questions asked while waiting carry a short time limit of their own
		expect(r.probeTimeouts.length).toBeGreaterThan(0);
		for (const t of r.probeTimeouts) expect(t).toBeLessThanOrEqual(15_000);
	});

	test("a revert that timed out waits until libvirt has no job left, then succeeds", async () => {
		let controls = 0;
		const r = slowRig({
			slow: { "snapshot-revert": ["timeout"] },
			list: () => "s\n",
			current: () => "s\n",
			get control() {
				return controls++ < 2 ? "job\n" : "ok\n";
			},
		});
		await r.snapshots.revertSnapshot("fx-linux", "s");
		expect(controls).toBe(3);
		expect(r.slowCalls.get("snapshot-revert")).toBe(1);
	});

	test("a delete that timed out is done once the snapshot is gone from the list", async () => {
		const r = slowRig({
			slow: { "snapshot-delete": ["timeout"] },
			list: (n) => (n === 0 ? "s\n" : "\n"),
		});
		await r.snapshots.deleteSnapshot("fx-linux", "s");
		expect(r.slowCalls.get("snapshot-delete")).toBe(1);
	});

	test("other failures are not retried or waited on", async () => {
		const r = slowRig({
			slow: {
				"snapshot-delete": [{ code: 1, stderr: "error: internal error\n" }],
			},
			list: () => "s\n",
		});
		await expect(
			r.snapshots.deleteSnapshot("fx-linux", "s"),
		).rejects.toMatchObject({ code: "INTERNAL" });
		expect(r.sleeps).toEqual([]);
	});
});

const RAW = fixture("dumpxml-linux-uefi.xml").replace(
	"<driver name='qemu' type='qcow2' discard='unmap'/>",
	"<driver name='qemu' type='raw' discard='unmap'/>",
);
const DIR = "/var/lib/libvirt/images/neo-vms";
/** What a running machine made by neo shows: the disks are files. */
const RAW_FILE = RAW.replace(
	"<disk type='volume' device='disk'>",
	"<disk type='file' device='disk'>",
).replace(
	"<source pool='neo-vms' volume='fx-linux-disk0.qcow2'/>",
	`<source file='${DIR}/fx-linux-disk0.qcow2'/>`,
);
const SPECS = [
	"--diskspec",
	`vda,snapshot=external,file=${DIR}/fx-linux-disk0.ext.qcow2`,
	"--diskspec",
	"sda,snapshot=no",
];
const CREATE = [
	"snapshot-create-as",
	"--domain",
	"fx-linux",
	"--name",
	"ext",
	"--atomic",
];
const AGENT = `qemu-agent-command --domain fx-linux {"execute":"guest-ping"}`;

describe("external snapshots (L9)", () => {
	const extTable = (create: string, more: Record<string, Reply> = {}) => ({
		[LIST]: { stdout: "\n" },
		[create]: {},
		"pool-refresh --pool neo-vms": {},
		[CURRENT]: { stdout: "ext\n" },
		[dump("ext")]: { stdout: fixture("snapshot-dumpxml-offline.xml") },
		...more,
	});
	const input = { snapshot: "ext", description: "", memory: false };

	test("a stopped machine: disk-only, an overlay per writable disk, no overlay for the CD, then the pool is refreshed", async () => {
		const inserted: unknown[][] = [];
		const r = rig(
			extTable([...CREATE, "--disk-only", ...SPECS].join(" "), {
				"change-media --domain fx-linux --path sda --eject --config --force":
					{},
			}),
			{
				xml: RAW,
				media: {
					setCdrom: async (...args: unknown[]) => {
						inserted.push(args);
					},
				},
			},
		);
		await r.snapshots.createSnapshot("fx-linux", input);
		const create = r.calls.find((c) => c[0] === "snapshot-create-as");
		expect(create).toEqual([...CREATE, "--disk-only", ...SPECS]);
		// The CD is out while the snapshot is made (the stored definition would otherwise name a pool volume) and back after.
		const verbs = r.calls.map((c) => c[0]);
		expect(verbs.indexOf("change-media")).toBeLessThan(
			verbs.indexOf("snapshot-create-as"),
		);
		expect(inserted).toEqual([
			["fx-linux", "sda", { pool: "neo-iso", volume: "fx-dummy.iso" }],
		]);
		expect(r.calls.some((c) => c[0] === "qemu-agent-command")).toBe(false);
		expect(r.calls.map((c) => c[0])).toContain("pool-refresh");
		// The disk is written as a file first: libvirt cannot revert a volume-type disk to an external snapshot.
		expect(r.inputs).toHaveLength(1);
		expect(r.inputs[0]).toContain(`<disk type='file' device='disk'>`);
		expect(r.inputs[0]).toContain(
			`<source file='${DIR}/fx-linux-disk0.qcow2'/>`,
		);
		expect(r.inputs[0]).not.toContain("pool='neo-vms'");
		expect(r.calls.findIndex((c) => c[0] === "define")).toBeLessThan(
			r.calls.findIndex((c) => c[0] === "snapshot-create-as"),
		);
	});

	/** A CD that neo defines (2c.0): a plain file in the pool directory, not a pool volume. */
	const FILE_CD = RAW_FILE.replace(
		"<disk type='volume' device='cdrom'>",
		"<disk type='file' device='cdrom'>",
	).replace(
		"<source pool='neo-iso' volume='fx-dummy.iso'/>",
		"<source file='/var/lib/libvirt/images/neo-iso/fx-dummy.iso'/>",
	);

	test("external snapshot of a running machine with a file CD does not eject", async () => {
		const inserted: unknown[][] = [];
		const r = rig(extTable([...CREATE, "--disk-only", ...SPECS].join(" ")), {
			xml: FILE_CD,
			domstate: "running (booted)",
			media: {
				setCdrom: async (...args: unknown[]) => {
					inserted.push(args);
				},
			},
		});
		await r.snapshots.createSnapshot("fx-linux", input);
		// no change-media at all: the stored definition names a file, which libvirt can revert
		expect(r.calls.some((c) => c[0] === "change-media")).toBe(false);
		expect(inserted).toEqual([]);
		expect(r.calls.find((c) => c[0] === "snapshot-create-as")).toEqual([
			...CREATE,
			"--disk-only",
			...SPECS,
		]);
	});

	test("a revert still ejects a file CD and puts it back: libvirt would put an overlay on the ISO (found on the real host)", async () => {
		const inserted: unknown[][] = [];
		const r = rig(
			{
				"snapshot-list --domain fx-linux --name --external": {
					stdout: "ext\n",
				},
				[dump("ext")]: { stdout: fixture("snapshot-dumpxml-offline.xml") },
				"change-media --domain fx-linux --path sda --eject --config --force":
					{},
				"snapshot-revert --domain fx-linux --snapshotname ext": {},
				[CURRENT]: { stdout: "ext\n" },
			},
			{
				xml: FILE_CD,
				media: {
					setCdrom: async (...args: unknown[]) => {
						inserted.push(args);
					},
				},
			},
		);
		await r.snapshots.revertSnapshot("fx-linux", "ext");
		const verbs = r.calls.map((c) => c[0]);
		expect(verbs.indexOf("change-media")).toBeLessThan(
			verbs.indexOf("snapshot-revert"),
		);
		expect(inserted).toEqual([
			["fx-linux", "sda", { pool: "neo-iso", volume: "fx-dummy.iso" }],
		]);
	});

	test("a failed re-insert becomes a notice for the Logs tab, not silence", async () => {
		const notices: unknown[] = [];
		const r = rig(
			extTable([...CREATE, "--disk-only", ...SPECS].join(" "), {
				"change-media --domain fx-linux --path sda --eject --config --force":
					{},
			}),
			{
				xml: RAW,
				media: {
					setCdrom: async () => {
						throw new NeoError("CONFLICT", "The image is in use");
					},
				},
				notify: (notice) => notices.push(notice),
			},
		);
		// the snapshot itself still succeeds
		await expect(
			r.snapshots.createSnapshot("fx-linux", input),
		).resolves.toMatchObject({ name: expect.any(String) });
		expect(notices).toEqual([
			{
				type: "notice",
				name: "fx-linux",
				code: "cdrom.reinsert-failed",
				message: expect.stringContaining("fx-dummy.iso"),
			},
		]);
		expect((notices[0] as { message: string }).message).toContain("drive sda");
	});

	test("a running machine with memory: --memspec, no --disk-only", async () => {
		const r = rig(
			extTable(
				[
					...CREATE,
					"--memspec",
					`file=${DIR}/fx-linux.ext.mem,snapshot=external`,
					...SPECS,
				].join(" "),
				{ "domcontrol --domain fx-linux": { stdout: "ok\n" } },
			),
			{ xml: RAW_FILE, domstate: "running (booted)" },
		);
		const claimed: string[][] = [];
		await r.snapshots.createSnapshot(
			"fx-linux",
			{ ...input, memory: true },
			{
				// HOLDINGS rule 3: the overlays and the memory file are claimed before libvirt makes them
				claim: async (volumes) => {
					claimed.push([...volumes]);
					expect(r.calls.map((c) => c[0])).not.toContain("snapshot-create-as");
				},
			},
		);
		const create = r.calls.find((c) => c[0] === "snapshot-create-as") ?? [];
		expect(create).toContain("--memspec");
		expect(create).not.toContain("--disk-only");
		expect(claimed).toHaveLength(1);
		expect(claimed[0]).toContain("fx-linux.ext.mem");
		expect(
			claimed[0]?.filter((v) => v.endsWith(".ext.qcow2")).length,
		).toBeGreaterThan(0);
	});

	test("a memory file that is there already is refused before libvirt runs (m-C)", async () => {
		const r = rig(
			extTable(
				[
					...CREATE,
					"--memspec",
					`file=${DIR}/fx-linux.ext.mem,snapshot=external`,
					...SPECS,
				].join(" "),
				{ "domcontrol --domain fx-linux": { stdout: "ok\n" } },
			),
			{
				xml: RAW_FILE,
				domstate: "running (booted)",
				media: {
					setCdrom: async () => undefined,
					// box 1 made a raw volume of that name (or it is a disk of another machine)
					volumes: async () =>
						[{ name: "fx-linux.ext.mem" }] as Awaited<
							ReturnType<VmDriver["volumes"]>
						>,
				},
			},
		);
		await expect(
			r.snapshots.createSnapshot("fx-linux", { ...input, memory: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(r.calls.map((c) => c[0])).not.toContain("snapshot-create-as");
	});

	test("a running machine without memory: --disk-only, quiesced when the guest agent answers, not when it does not", async () => {
		const withAgent = rig(
			extTable([...CREATE, "--disk-only", "--quiesce", ...SPECS].join(" "), {
				[AGENT]: { stdout: '{"return":{}}\n' },
			}),
			{ xml: RAW_FILE, domstate: "running (booted)" },
		);
		await withAgent.snapshots.createSnapshot("fx-linux", input);
		expect(
			withAgent.calls.find((c) => c[0] === "snapshot-create-as"),
		).toContain("--quiesce");

		const without = rig(
			extTable([...CREATE, "--disk-only", ...SPECS].join(" "), {
				[AGENT]: { code: 1, stderr: "error: Guest agent is not responding\n" },
			}),
			{ xml: RAW_FILE, domstate: "running (booted)" },
		);
		await without.snapshots.createSnapshot("fx-linux", input);
		expect(
			without.calls.find((c) => c[0] === "snapshot-create-as"),
		).not.toContain("--quiesce");
	});

	test("memory is refused for a machine with a clipboard channel, before anything is created", async () => {
		const xml = RAW_FILE.replace(
			"    <graphics",
			"    <channel type='qemu-vdagent'><source><clipboard copypaste='yes'/></source><target type='virtio' name='com.redhat.spice.0'/></channel>\n    <graphics",
		);
		const r = rig(
			{ [LIST]: { stdout: "\n" } },
			{ xml, domstate: "running (booted)" },
		);
		await expect(
			r.snapshots.createSnapshot("fx-linux", { ...input, memory: true }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("without memory"),
		});
		expect(r.calls.some((c) => c[0] === "snapshot-create-as")).toBe(false);
	});

	test("a running machine that still has volume-type disks is asked to restart, nothing is created", async () => {
		const r = rig(
			{ [LIST]: { stdout: "\n" } },
			{ xml: RAW, domstate: "running (booted)" },
		);
		await expect(
			r.snapshots.createSnapshot("fx-linux", input),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("start it again"),
		});
		expect(r.calls.some((c) => c[0] === "snapshot-create-as")).toBe(false);
	});

	test("kinds: nothing external is one question, a mix asks for the internal ones too", async () => {
		const none = rig({});
		expect(await none.snapshots.kinds("fx-linux")).toEqual([]);
		expect(none.calls).toHaveLength(1);
		const mixed = rig({
			"snapshot-list --domain fx-linux --name --external": { stdout: "a\n" },
			"snapshot-list --domain fx-linux --name --internal": { stdout: "b\n" },
		});
		expect(await mixed.snapshots.kinds("fx-linux")).toEqual([
			{ kind: "external" },
			{ kind: "internal" },
		]);
	});

	test("count: every snapshot of the machine, internal ones too; a failed question is an error", async () => {
		const none = rig({});
		expect(await none.snapshots.count("fx-linux")).toBe(0);
		const some = rig({
			"snapshot-list --domain fx-linux --name": { stdout: "a\n\nb\nc\n" },
		});
		expect(await some.snapshots.count("fx-linux")).toBe(3);
		const failing = rig({
			"snapshot-list --domain fx-linux --name": { code: 1, stderr: "error: x" },
		});
		await expect(failing.snapshots.count("fx-linux")).rejects.toThrow();
	});

	test("kinds: a failed question is an error, not 'no snapshots' (it would allow an internal snapshot on top of external ones)", async () => {
		const failing = rig({
			"snapshot-list --domain fx-linux --name --external": {
				code: 1,
				stderr: "error: Timed out during operation",
			},
		});
		await expect(failing.snapshots.kinds("fx-linux")).rejects.toThrow();
		const half = rig({
			"snapshot-list --domain fx-linux --name --external": { stdout: "a\n" },
			"snapshot-list --domain fx-linux --name --internal": {
				code: 1,
				stderr: "error: Timed out during operation",
			},
		});
		await expect(half.snapshots.kinds("fx-linux")).rejects.toThrow();
	});

	const revertTable = (extra: Record<string, Reply> = {}) => ({
		"snapshot-list --domain fx-linux --name --external": { stdout: "ext\n" },
		[dump("ext")]: { stdout: fixture("snapshot-dumpxml-offline.xml") },
		"change-media --domain fx-linux --path sda --eject --config --force": {},
		"snapshot-revert --domain fx-linux --snapshotname ext": {},
		[CURRENT]: { stdout: "ext\n" },
		...extra,
	});

	test("revert ejects the CD first and puts it back after (stopped machine: config only)", async () => {
		const inserted: unknown[][] = [];
		const r = rig(revertTable(), {
			media: {
				setCdrom: async (...args: unknown[]) => {
					inserted.push(args);
				},
			},
		});
		await r.snapshots.revertSnapshot("fx-linux", "ext");
		const verbs = r.calls.map((c) => c[0]);
		expect(verbs.indexOf("change-media")).toBeLessThan(
			verbs.indexOf("snapshot-revert"),
		);
		expect(inserted).toEqual([
			["fx-linux", "sda", { pool: "neo-iso", volume: "fx-dummy.iso" }],
		]);
		const revert = r.calls.find((c) => c[0] === "snapshot-revert") ?? [];
		expect(revert).not.toContain("--running");
	});

	test("revert of a memory snapshot, and of any snapshot of a running machine, passes --running (CD flags add --live)", async () => {
		const r = rig(
			revertTable({
				[dump("ext")]: { stdout: fixture("snapshot-dumpxml-running.xml") },
				"change-media --domain fx-linux --path sda --eject --config --live --force":
					{},
				"change-media --domain fx-linux --path sda --update --source /var/lib/libvirt/images/neo-iso/fx-dummy.iso --config --live --force":
					{},
				"snapshot-revert --domain fx-linux --snapshotname ext --running": {},
				"domcontrol --domain fx-linux": { stdout: "ok\n" },
			}),
			{ domstate: "running (booted)" },
		);
		await r.snapshots.revertSnapshot("fx-linux", "ext");
		expect(r.calls.find((c) => c[0] === "snapshot-revert")).toContain(
			"--running",
		);
	});

	test("two reverts of one machine are 1.1 s apart; the first one is not delayed", async () => {
		let clock = 10_000;
		const sleeps: number[] = [];
		const r = rig(revertTable(), {
			timing: {
				settleMs: 1000,
				pollMs: 10,
				sleep: async (ms) => {
					sleeps.push(ms);
					clock += ms;
				},
				now: () => clock,
				probeMs: 1000,
			},
		});
		await r.snapshots.revertSnapshot("fx-linux", "ext");
		expect(sleeps).toEqual([]);
		clock += 300;
		await r.snapshots.revertSnapshot("fx-linux", "ext");
		expect(sleeps).toEqual([800]);
		clock += 5_000;
		await r.snapshots.revertSnapshot("fx-linux", "ext");
		expect(sleeps).toEqual([800]);
	});

	test("deleting a non-leaf active external snapshot is CONFLICT with the branch message", async () => {
		const r = rig({
			"snapshot-delete --domain fx-linux --snapshotname ext": {
				code: 1,
				stderr:
					"error: unsupported configuration: deletion of active external snapshot that is not a leaf snapshot is not supported\n",
			},
		});
		await expect(
			r.snapshots.deleteSnapshot("fx-linux", "ext"),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message:
				"Delete the newer snapshots of this branch first, or roll back to another snapshot first",
		});
	});
});

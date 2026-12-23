import { readFileSync } from "node:fs";
import { NeoError } from "@neo/shared";
import { describe, expect, test } from "vitest";
import type { HostExec, VolumeInfo } from "../ports.js";
import {
	backupVolumeName,
	backupXml,
	createBackup,
	parseJobInfo,
} from "./backup.js";
import { createDomains } from "./domains.js";
import { createVirsh } from "./virsh.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

type Reply = { code?: number; stdout?: string; stderr?: string };

/** The fixture's definition, its first disk with another `driver type` when one is given. */
const xmlOf = (diskType?: string): string => {
	const xml = fixture("dumpxml-linux-uefi.xml");
	return diskType
		? xml.replace(
				"<driver name='qemu' type='qcow2' discard='unmap'/>",
				`<driver name='qemu' type='${diskType}' discard='unmap'/>`,
			)
		: xml;
};

const ID = "abcdef012345";
const DIR = "/var/lib/libvirt/images/neo-vms";
const VOLUME = `neo-backup-${ID}-vda.qcow2`;

const running = (done: number, total = 100) =>
	`Job type:         Unbounded\nOperation:        Backup\nData processed:   ${done} MiB\nData remaining:   ${total - done} MiB\nData total:       ${total} MiB\n`;
const none = "Job type:         None\n";
const completed = (type = "Completed") =>
	`Job type:         ${type}\nOperation:        Backup\nData processed:   100 MiB\nData total:       100 MiB\n`;

function rig(
	opts: {
		state?: string;
		agent?: boolean;
		/** What `domjobinfo` says on each look, in order; the last one repeats. */
		jobs?: string[];
		final?: string;
		beginFails?: boolean;
		/** Volumes the pool shows after the copy was written (the scratch volume). */
		volumeExists?: boolean;
		scratchThere?: boolean;
		abortFails?: boolean;
		onSleep?: (calls: number) => void;
		/** The `driver type` of the first disk (qcow2 in the fixture). */
		diskType?: string;
	} = {},
) {
	const calls: string[][] = [];
	const inputs: string[] = [];
	const jobs = [...(opts.jobs ?? [none])];
	let looks = 0;
	const table: Record<string, Reply> = {
		"dumpxml --domain fx-linux --inactive": {
			stdout: xmlOf(opts.diskType),
		},
		"dumpxml --domain fx-linux": { stdout: xmlOf(opts.diskType) },
		"domstate --domain fx-linux --reason": {
			stdout: `${opts.state ?? "running (booted)"}\n`,
		},
		"dominfo --domain fx-linux": { stdout: "Autostart: disable\n" },
		"domblkinfo --domain fx-linux --device vda": {
			stdout: "Capacity: 100\nAllocation: 10\n",
		},
		"domblkinfo --domain fx-linux --device sda": {
			stdout: "Capacity: 0\nAllocation: 0\n",
		},
		"vol-info --pool neo-vms --vol fx-linux-disk0.qcow2 --bytes": {
			stdout: "Capacity: 100 bytes\nAllocation: 10 bytes\n",
		},
		'qemu-agent-command --domain fx-linux {"execute":"guest-ping"}': opts.agent
			? { stdout: '{"return":{}}\n' }
			: { code: 1, stderr: "error: Guest agent is not responding" },
		"pool-refresh --pool neo-vms": {},
		"domjobabort --domain fx-linux": opts.abortFails
			? { code: 1, stderr: "error: no job" }
			: {},
	};
	const exec: HostExec = async (_file, args, execOpts) => {
		const argv = args.slice(2);
		calls.push(argv);
		if (execOpts?.input !== undefined) inputs.push(execOpts.input);
		const line = argv.join(" ");
		if (argv[0] === "backup-begin" && argv.includes("--quiesce"))
			return {
				code: 1,
				stdout: "",
				stderr:
					"error: command 'backup-begin' doesn't support option --quiesce",
			};
		if (argv[0] === "backup-begin") {
			// libvirt has made the scratch file (a failed begin may leave it behind)
			present = opts.volumeExists ?? true;
			if (opts.beginFails)
				return { code: 1, stdout: "", stderr: "error: backup refused" };
			return { code: 0, stdout: "Backup started\n", stderr: "" };
		}
		if (line === "domjobinfo --domain fx-linux --completed")
			return {
				code: 0,
				stdout: opts.final ?? completed(),
				stderr: "",
			};
		if (line === "domjobinfo --domain fx-linux") {
			looks++;
			opts.onSleep?.(looks);
			const next = jobs.length > 1 ? jobs.shift() : jobs[0];
			return { code: 0, stdout: next ?? none, stderr: "" };
		}
		const hit = table[line];
		if (!hit)
			return { code: 1, stdout: "", stderr: `error: unscripted: ${line}` };
		return {
			code: hit.code ?? 0,
			stdout: hit.stdout ?? "",
			stderr: hit.stderr ?? "",
		};
	};
	const virsh = createVirsh(exec);
	const domains = createDomains(virsh);
	const removed: string[] = [];
	const converted: unknown[] = [];
	// the scratch file is there once libvirt has made it (or, for `scratchThere`, before the copy begins)
	let present = opts.scratchThere ?? false;
	const volume = (name: string): VolumeInfo => ({
		name,
		path: `${DIR}/${name}`,
		format: "qcow2",
		capacityBytes: 100,
		allocationBytes: 4096,
		mtime: null,
	});
	const storage = {
		async volumes() {
			return present ? [volume(VOLUME)] : [];
		},
		async deleteVolume(_pool: string, name: string) {
			removed.push(name);
			present = false;
		},
		async convertVolume(from: unknown, to: unknown) {
			converted.push([from, to]);
			present = true;
		},
	};
	const backup = createBackup({
		virsh,
		domains,
		storage: storage as never,
		sleep: async () => {},
	});
	return { calls, inputs, removed, converted, backup };
}

const OPTS = { id: ID, quiesce: false, scratchDir: DIR };
const names = (calls: string[][]) => calls.map((c) => c[0]);

describe("backupXml", () => {
	test("this disk goes to the scratch file, every other disk and CD is left out", () => {
		const xml = backupXml("vda", `${DIR}/${VOLUME}`, ["vdb", "sda"]);
		expect(xml).toContain("<domainbackup mode='push'>");
		expect(xml).toContain("<disk name='vda' backup='yes' type='file'>");
		expect(xml).toContain(`<target file='${DIR}/${VOLUME}'/>`);
		expect(xml).toContain("<driver type='qcow2'/>");
		expect(xml).toContain("<disk name='vdb' backup='no'/>");
		expect(xml).toContain("<disk name='sda' backup='no'/>");
	});

	test("a name with markup is escaped, never inserted as it is", () => {
		const xml = backupXml("vda", "/x'/><evil/>", ["a'b"]);
		expect(xml).not.toContain("<evil/>");
		expect(xml).not.toContain("a'b");
	});
});

describe("backupVolumeName", () => {
	test("carries only the job id and the disk name", () => {
		expect(backupVolumeName(ID, "vda")).toBe(VOLUME);
	});
});

describe("parseJobInfo", () => {
	test("type and progress", () => {
		expect(parseJobInfo(running(25))).toEqual({
			type: "Unbounded",
			processed: 25 * 1024 ** 2,
			total: 100 * 1024 ** 2,
		});
	});
	test("no job", () => {
		expect(parseJobInfo(none)).toEqual({
			type: "None",
			processed: null,
			total: null,
		});
	});
	test("garbage is no job and no numbers", () => {
		expect(parseJobInfo("???")).toEqual({
			type: "None",
			processed: null,
			total: null,
		});
	});
});

describe("backupDisk of a running machine", () => {
	test("begins a push backup with the XML on stdin, waits for the job, refreshes the pool and returns the copy", async () => {
		const progress: number[] = [];
		const r = rig({ jobs: [running(25), running(50), none] });
		const result = await r.backup.backupDisk("fx-linux", "vda", {
			...OPTS,
			onProgress: (p) => progress.push(p),
		});
		expect(result).toEqual({
			file: `${DIR}/${VOLUME}`,
			format: "qcow2",
			bytes: 4096,
			quiesced: false,
		});
		const begin = r.calls.find((c) => c[0] === "backup-begin");
		expect(begin).toEqual([
			"backup-begin",
			"--domain",
			"fx-linux",
			"--backupxml",
			"/dev/stdin",
		]);
		expect(r.inputs).toHaveLength(1);
		expect(r.inputs[0]).toContain(`<target file='${DIR}/${VOLUME}'/>`);
		expect(r.inputs[0]).toContain("<disk name='sda' backup='no'/>");
		expect(r.inputs[0]).not.toContain("name='vda' backup='no'");
		expect(progress).toEqual([25, 50, 100]);
		expect(r.calls).toContainEqual(["pool-refresh", "--pool", "neo-vms"]);
		expect(names(r.calls)).not.toContain("domjobabort");
		expect(r.removed).toEqual([]);
	});

	test("no quiesce asked: the agent is not even asked", async () => {
		const r = rig({ agent: true });
		await r.backup.backupDisk("fx-linux", "vda", OPTS);
		expect(names(r.calls)).not.toContain("qemu-agent-command");
		expect(r.calls.find((c) => c[0] === "backup-begin")).not.toContain(
			"--quiesce",
		);
	});

	// libvirt 11.3 has no `--quiesce` on backup-begin ("command 'backup-begin' doesn't support option --quiesce"), and a
	// `domfsfreeze` can hang inside libvirtd: a running machine is copied crash-consistent, an answering agent or not.
	test("quiesce asked and the agent answers: still no --quiesce, the copy says it was not quiesced", async () => {
		const r = rig({ agent: true });
		const made = await r.backup.backupDisk("fx-linux", "vda", {
			...OPTS,
			quiesce: true,
		});
		expect(r.calls.find((c) => c[0] === "backup-begin")).not.toContain(
			"--quiesce",
		);
		expect(made.quiesced).toBe(false);
	});

	test("no virsh call of the backup path carries --quiesce or freezes the guest", async () => {
		for (const agent of [true, false]) {
			const r = rig({ agent, jobs: [running(10), none] });
			await r.backup.backupDisk("fx-linux", "vda", { ...OPTS, quiesce: true });
			expect(r.calls.flat().filter((a) => a.includes("--quiesce"))).toEqual([]);
			expect(names(r.calls)).not.toContain("domfsfreeze");
			expect(names(r.calls)).not.toContain("domfsthaw");
			expect(names(r.calls)).not.toContain("qemu-agent-command");
		}
	});

	test("the copy point is announced after backup-begin returned and before the job is awaited", async () => {
		const r = rig({ jobs: [running(10), none] });
		const seen: number[] = [];
		await r.backup.backupDisk("fx-linux", "vda", {
			...OPTS,
			onBegun: async () => {
				seen.push(r.calls.filter((c) => c[0] === "domjobinfo").length);
				expect(r.calls.some((c) => c[0] === "backup-begin")).toBe(true);
			},
		});
		expect(seen).toEqual([0]);
	});

	test("a failing copy-point callback abandons the copy: the job is aborted and the scratch file removed", async () => {
		const r = rig({ jobs: [running(10)] });
		await expect(
			r.backup.backupDisk("fx-linux", "vda", {
				...OPTS,
				onBegun: async () => {
					throw new Error("firmware unreadable");
				},
			}),
		).rejects.toThrow(/firmware unreadable/);
		expect(r.calls).toContainEqual(["domjobabort", "--domain", "fx-linux"]);
		expect(r.removed).toEqual([VOLUME]);
	});

	test("quiesce asked but the agent is silent: the same crash-consistent copy", async () => {
		const r = rig({ agent: false });
		const made = await r.backup.backupDisk("fx-linux", "vda", {
			...OPTS,
			quiesce: true,
		});
		expect(r.calls.find((c) => c[0] === "backup-begin")).not.toContain(
			"--quiesce",
		);
		expect(made.quiesced).toBe(false);
	});

	test("a cancelled export aborts the job and removes the scratch file", async () => {
		const controller = new AbortController();
		const r = rig({
			jobs: [running(10)],
			onSleep: (n) => {
				if (n === 2) controller.abort();
			},
		});
		await expect(
			r.backup.backupDisk("fx-linux", "vda", {
				...OPTS,
				signal: controller.signal,
			}),
		).rejects.toThrow();
		expect(r.calls).toContainEqual(["domjobabort", "--domain", "fx-linux"]);
		expect(r.removed).toEqual([VOLUME]);
	});

	test("a job that did not complete is an error and the scratch file goes", async () => {
		const r = rig({ final: completed("Failed") });
		await expect(
			r.backup.backupDisk("fx-linux", "vda", OPTS),
		).rejects.toMatchObject({ code: "INTERNAL" });
		expect(r.removed).toEqual([VOLUME]);
	});

	test("backup-begin refused: no job to abort, the scratch file is removed if it was created", async () => {
		const r = rig({ beginFails: true });
		await expect(r.backup.backupDisk("fx-linux", "vda", OPTS)).rejects.toThrow(
			NeoError,
		);
		expect(names(r.calls)).not.toContain("domjobabort");
		expect(r.removed).toEqual([VOLUME]);
	});

	test("a failing domjobabort does not hide the original error", async () => {
		const r = rig({ final: completed("Cancelled"), abortFails: true });
		await expect(
			r.backup.backupDisk("fx-linux", "vda", OPTS),
		).rejects.toMatchObject({ code: "INTERNAL" });
		expect(r.removed).toEqual([VOLUME]);
	});

	// HOLDINGS rule 3: the copy goes into a file libvirt makes, locked by the caller from before it exists
	test("the scratch file is claimed first; one that is already there is refused and left alone, nothing begins", async () => {
		const claimed: string[][] = [];
		const ok = rig();
		await ok.backup.backupDisk("fx-linux", "vda", {
			...OPTS,
			claim: async (volumes) => {
				claimed.push([...volumes]);
				expect(names(ok.calls)).not.toContain("backup-begin");
			},
		});
		expect(claimed).toEqual([[VOLUME]]);
		for (const state of ["running (booted)", "shut off (unknown)"]) {
			const there = rig({ state, scratchThere: true });
			await expect(
				there.backup.backupDisk("fx-linux", "vda", OPTS),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(names(there.calls)).not.toContain("backup-begin");
			expect(there.converted).toEqual([]);
			expect(there.removed).toEqual([]);
		}
	});

	test("nothing to remove when libvirt never saw the scratch file", async () => {
		const r = rig({ beginFails: true, volumeExists: false });
		await expect(
			r.backup.backupDisk("fx-linux", "vda", OPTS),
		).rejects.toThrow();
		expect(r.removed).toEqual([]);
	});
});

describe("backupDisk of a stopped machine", () => {
	test("libvirt converts the volume into the scratch volume; no backup job", async () => {
		const r = rig({ state: "shut off (unknown)", volumeExists: false });
		const result = await r.backup.backupDisk("fx-linux", "vda", OPTS);
		expect(r.converted).toEqual([
			[
				{ pool: "neo-vms", volume: "fx-linux-disk0.qcow2", format: "qcow2" },
				{ pool: "neo-vms", volume: VOLUME, format: "qcow2" },
			],
		]);
		expect(names(r.calls)).not.toContain("backup-begin");
		expect(result.bytes).toBe(4096);
	});

	// C-1 on box 1: the conversion goes by the format the definition says (the storage refuses a raw disk whose content looks like
	// another format), never by what libvirt sees in the file
	test("the source's format is what the definition says, and a disk that is neither raw nor qcow2 is not converted", async () => {
		const raw = rig({
			state: "shut off (unknown)",
			volumeExists: false,
			diskType: "raw",
		});
		await raw.backup.backupDisk("fx-linux", "vda", OPTS);
		expect(raw.converted).toEqual([
			[
				{ pool: "neo-vms", volume: "fx-linux-disk0.qcow2", format: "raw" },
				{ pool: "neo-vms", volume: VOLUME, format: "qcow2" },
			],
		]);
		const vmdk = rig({
			state: "shut off (unknown)",
			volumeExists: false,
			diskType: "vmdk",
		});
		await expect(
			vmdk.backup.backupDisk("fx-linux", "vda", OPTS),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(vmdk.converted).toEqual([]);
	});
});

describe("backupDisk refuses what is not safe", () => {
	test.each([
		["a target with a path", "vda/../x", OPTS],
		["a target that is not a disk name", "vda;rm", OPTS],
		["an id that is not a job id", "vda", { ...OPTS, id: "../../etc" }],
		["a short id", "vda", { ...OPTS, id: "abc" }],
		[
			"a scratch directory outside the machine pool",
			"vda",
			{ ...OPTS, scratchDir: "/etc" },
		],
		[
			"the ISO pool as scratch directory",
			"vda",
			{ ...OPTS, scratchDir: "/var/lib/libvirt/images/neo-iso" },
		],
	])("%s", async (_label, target, opts) => {
		const r = rig();
		await expect(
			r.backup.backupDisk("fx-linux", target, opts),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(names(r.calls)).not.toContain("backup-begin");
		expect(r.removed).toEqual([]);
	});

	test("a disk the machine does not have", async () => {
		const r = rig();
		await expect(
			r.backup.backupDisk("fx-linux", "vdz", OPTS),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(names(r.calls)).not.toContain("backup-begin");
	});

	test("a machine name that is hostile never reaches virsh", async () => {
		const r = rig();
		await expect(
			r.backup.backupDisk("--help", "vda", OPTS),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});
});

import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createBackupSnapshot } from "./backup-snapshot.js";
import { createDomains } from "./domains.js";
import { createVirsh } from "./virsh.js";

// The libvirt calls of the backup snapshot: a disk-only external snapshot of the disks that are read, merged back with
// `blockcommit --active --pivot --base`. The scripts are the method of the safety snapshot (AU0 spike) for any number of
// disks.

const fixture = readFileSync(
	new URL(
		"../../test/fixtures/libvirt/dumpxml-linux-uefi.xml",
		import.meta.url,
	),
	"utf8",
);

const DIR = "/var/lib/libvirt/images/neo-vms";
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const ID = "abc123def456";
const OTHER = "zzzzzzzzzzzz";
const FILE_DISK = fixture
	.replace(
		"<disk type='volume' device='disk'>",
		"<disk type='file' device='disk'>",
	)
	.replace(
		"<source pool='neo-vms' volume='fx-linux-disk0.qcow2'/>",
		`<source file='${DIR}/fx-linux-disk0.qcow2'/>`,
	)
	.replace(
		"<disk type='volume' device='cdrom'>",
		"<disk type='file' device='cdrom'>",
	)
	.replace(
		"<source pool='neo-iso' volume='fx-dummy.iso'/>",
		"<source file='/var/lib/libvirt/images/neo-iso/fx-dummy.iso'/>",
	);
const DISK1 = `<disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='${DIR}/fx-linux-disk1.qcow2'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <controller type='scsi'`;
const TWO_DISKS = FILE_DISK.replace("<controller type='scsi'", DISK1);
const RAW_DISK = FILE_DISK.replace(
	"<driver name='qemu' type='qcow2' discard='unmap'/>",
	"<driver name='qemu' type='raw' discard='unmap'/>",
);
const chainOf = (files: string[]) =>
	files.reduceRight(
		(inner, file) =>
			`<backingStore type='file'><format type='qcow2'/><source file='${DIR}/${file}'/>${inner}</backingStore>`,
		"<backingStore/>",
	);
/** The machine as libvirt shows it while it runs on layers: per disk the active file and the files behind it. */
function layered(
	xml: string,
	disks: {
		base: string;
		active: string;
		chain?: string[];
		chained?: boolean;
	}[],
): string {
	let out = xml;
	for (const { base, active, chain, chained = true } of disks)
		out = out.replace(
			`<source file='${DIR}/${base}'/>`,
			`<source file='${DIR}/${active}'/>${chained ? chainOf(chain ?? [base]) : ""}`,
		);
	return out;
}
const layer = (base: string, id = ID) =>
	`${base.replace(/\.[^.]*$/, "")}.neo-bk-${id}.qcow2`;

type Reply = { code?: number; stdout?: string; stderr?: string };
type Entry = Reply | Reply[];

function rig(
	opts: {
		xml?: string;
		inactive?: string;
		state?: string;
		dominfo?: string;
		snapshots?: string;
		volList?: string;
		table?: Record<string, Entry>;
	} = {},
) {
	const calls: string[][] = [];
	const live = opts.xml ?? FILE_DISK;
	const table: Record<string, Entry> = {
		"dumpxml --domain fx-linux": { stdout: live },
		"dumpxml --domain fx-linux --inactive": {
			stdout: opts.inactive ?? opts.xml ?? FILE_DISK,
		},
		"domstate --domain fx-linux --reason": {
			stdout: `${opts.state ?? "running (booted)"}\n`,
		},
		"dominfo --domain fx-linux": {
			stdout:
				opts.dominfo ??
				"Id: 3\nName: fx-linux\nPersistent: yes\nManaged save: no\n",
		},
		"snapshot-list --domain fx-linux --name": {
			stdout: opts.snapshots ?? "\n",
		},
		"blockjob --domain fx-linux vda --raw": {},
		"blockjob --domain fx-linux vdb --raw": {},
		"pool-refresh --pool neo-vms": {},
		// who uses the pool's files, asked before any layer file is deleted
		"list --all --uuid --name": { stdout: `${UUID} fx-linux\n` },
		[`dumpxml --domain ${UUID}`]: { stdout: opts.inactive ?? FILE_DISK },
		[`dumpxml --domain ${UUID} --inactive`]: {
			stdout: opts.inactive ?? FILE_DISK,
		},
		"vol-dumpxml --pool neo-vms --vol fx-linux-disk0.qcow2": {
			stdout: "<volume/>",
		},
		"vol-dumpxml --pool neo-vms --vol fx-linux-disk1.qcow2": {
			stdout: "<volume/>",
		},
		"pool-list --name": { stdout: "neo-iso\nneo-vms\n" },
		"vol-list --pool neo-vms": {
			stdout:
				opts.volList ??
				` Name   Path\n-----------\n fx-linux-disk0.qcow2   ${DIR}/fx-linux-disk0.qcow2\n`,
		},
		...opts.table,
	};
	const seen = new Map<string, number>();
	const exec: HostExec = async (_file, args) => {
		const argv = args.slice(2);
		calls.push(argv);
		const key = argv.join(" ");
		const entry = table[key];
		if (!entry)
			return { code: 1, stdout: "", stderr: `error: unscripted: ${key}` };
		const index = seen.get(key) ?? 0;
		seen.set(key, index + 1);
		const hit = Array.isArray(entry)
			? (entry[Math.min(index, entry.length - 1)] ?? {})
			: entry;
		return {
			code: hit.code ?? 0,
			stdout: hit.stdout ?? "",
			stderr: hit.stderr ?? "",
		};
	};
	const virsh = createVirsh(exec);
	const domains = createDomains(virsh);
	const backup = createBackupSnapshot(virsh, domains, {
		readHead: async () => Buffer.alloc(0),
		wait: async () => {},
	});
	return { calls, backup };
}

const names = (calls: string[][]) => calls.map((c) => c[0]);
const volList = (...volumes: string[]) =>
	` Name   Path\n-----------\n${volumes.map((v) => ` ${v}   ${DIR}/${v}\n`).join("")}`;

describe("backupSnapshotSupport", () => {
	test("a running machine with two qcow2 disks and a CD is supported", async () => {
		expect(
			await rig({ xml: TWO_DISKS }).backup.backupSnapshotSupport("fx-linux", [
				"vda",
				"vdb",
			]),
		).toEqual({ ok: true });
	});

	test("a single disk of a machine with a second disk is supported", async () => {
		expect(
			await rig({ xml: TWO_DISKS }).backup.backupSnapshotSupport("fx-linux", [
				"vda",
			]),
		).toEqual({ ok: true });
	});

	const refused: [string, Parameters<typeof rig>[0], string][] = [
		["a paused machine", { state: "paused (user)" }, "fx-linux is paused"],
		[
			"a machine that is off",
			{ state: "shut off (shutdown)" },
			"fx-linux is not running",
		],
		[
			"a transient machine",
			{ dominfo: "Persistent: no\nManaged save: no\n" },
			"fx-linux is not a persistent machine",
		],
		[
			"a managed save",
			{ dominfo: "Persistent: yes\nManaged save: yes\n" },
			"fx-linux has a saved state (managed save); start it normally once first",
		],
		[
			"snapshots of the owner",
			{ snapshots: "before\n" },
			"fx-linux has snapshots of its own; this backup copies the whole disk the old way",
		],
		[
			"a raw disk",
			{ xml: RAW_DISK },
			"The disk vda of fx-linux is not a qcow2 image",
		],
		[
			"an older definition with pool volumes",
			{ xml: fixture },
			"fx-linux was defined by an older version of neod; shut it down and start it once",
		],
		[
			"a disk outside the machine pool",
			{
				xml: FILE_DISK.replace(
					`${DIR}/fx-linux-disk0.qcow2`,
					"/mnt/nas/fx-linux-disk0.qcow2",
				),
			},
			"The disk vda of fx-linux is not in neod's machine storage (a NAS share or another place)",
		],
		[
			"a shareable disk",
			{
				xml: FILE_DISK.replace(
					"<target dev='vda' bus='virtio'/>",
					"<target dev='vda' bus='virtio'/><shareable/>",
				),
			},
			"A disk of fx-linux is shareable (another machine may write to it); a backup cannot freeze it",
		],
		[
			"a TPM that is not emulated",
			{
				xml: FILE_DISK.replace(
					"<controller type='scsi'",
					"<tpm model='tpm-crb'><backend type='passthrough'><device path='/dev/tpm0'/></backend></tpm><controller type='scsi'",
				),
			},
			"The TPM of fx-linux is not an emulated one (passthrough backend); its state cannot be copied",
		],
	];
	test.each(refused)(
		"%s is refused with its reason",
		async (_label, opts, reason) => {
			const r = rig(opts);
			expect(await r.backup.backupSnapshotSupport("fx-linux", ["vda"])).toEqual(
				{ ok: false, reason },
			);
			await expect(
				r.backup.beginBackupSnapshot("fx-linux", ID, ["vda"]),
			).rejects.toMatchObject({ code: "CONFLICT", message: reason });
			expect(names(r.calls)).not.toContain("snapshot-create-as");
		},
	);

	test("an emulated TPM is fine", async () => {
		const xml = FILE_DISK.replace(
			"<controller type='scsi'",
			"<tpm model='tpm-crb'><backend type='emulator' version='2.0'/></tpm><controller type='scsi'",
		);
		expect(
			await rig({ xml }).backup.backupSnapshotSupport("fx-linux", ["vda"]),
		).toEqual({ ok: true });
	});

	test("a layer of an earlier backup is a leftover with its run id", async () => {
		const xml = layered(FILE_DISK, [
			{
				base: "fx-linux-disk0.qcow2",
				active: layer("fx-linux-disk0.qcow2"),
			},
		]);
		expect(
			await rig({ xml }).backup.backupSnapshotSupport("fx-linux", ["vda"]),
		).toEqual({
			ok: false,
			reason:
				"a backup's working layer of an earlier run is still in place; neod merges it",
			leftoverId: ID,
		});
	});

	test("a safety snapshot of auto-update is in place", async () => {
		const xml = layered(FILE_DISK, [
			{
				base: "fx-linux-disk0.qcow2",
				active: "fx-linux-disk0.neo-au-0f1e2d3c-4b5a.qcow2",
			},
		]);
		const support = await rig({ xml }).backup.backupSnapshotSupport(
			"fx-linux",
			["vda"],
		);
		expect(support).toEqual({
			ok: false,
			reason: "an auto-update safety snapshot is in place",
		});
	});

	test("a disk that the next start takes from another file is not snapshotted: it would boot without the layer", async () => {
		const inactive = FILE_DISK.replace(
			`<source file='${DIR}/fx-linux-disk0.qcow2'/>`,
			`<source file='${DIR}/fx-linux-other.qcow2'/>`,
		);
		const support = await rig({ inactive }).backup.backupSnapshotSupport(
			"fx-linux",
			["vda"],
		);
		expect(support).toEqual({
			ok: false,
			reason:
				"The disk vda of fx-linux is defined differently for its next start; shut it down and start it once",
		});
	});

	test("an unknown disk is NOT_FOUND", async () => {
		await expect(
			rig().backup.backupSnapshotSupport("fx-linux", ["vdz"]),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("a drive name that could add an option to the snapshot command is refused", async () => {
		const target = FILE_DISK.replace(
			"<target dev='sda' bus='scsi'/>",
			"<target dev='sda,x=y' bus='scsi'/>",
		);
		const r = rig({ xml: target });
		const support = await r.backup.backupSnapshotSupport("fx-linux", ["vda"]);
		expect(support.ok === false && support.reason).toContain("name");
		expect(names(r.calls)).not.toContain("snapshot-create-as");
	});

	test.each([
		["ABC"],
		["../x"],
		["abc123def4567"],
		["abc123def45"],
		["abc 23def456"],
	])("the id %j is INVALID before virsh runs", async (bad) => {
		const r = rig();
		await expect(
			r.backup.beginBackupSnapshot("fx-linux", bad, ["vda"]),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.backup.endBackupSnapshot("fx-linux", bad),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.backup.backupOverlayBytes("fx-linux", bad),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});

	test("hostile targets and names are INVALID and run nothing", async () => {
		const r = rig();
		for (const bad of ["vda,snapshot=no", "-x", "vda vdb", ""])
			await expect(
				r.backup.beginBackupSnapshot("fx-linux", ID, [bad]),
			).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.backup.beginBackupSnapshot("fx-linux", ID, []),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.backup.beginBackupSnapshot("fx-linux", ID, ["vda", "vda"]),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			r.backup.beginBackupSnapshot("-x", ID, ["vda"]),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});
});

describe("beginBackupSnapshot", () => {
	const create = (specs: string) =>
		`snapshot-create-as --domain fx-linux --name neo-bk-${ID} --disk-only --atomic --no-metadata ${specs}`;

	test("one atomic disk-only snapshot with an external layer per target, none for the CD, and no --quiesce", async () => {
		const key = create(
			`--diskspec vda,snapshot=external,file=${DIR}/${layer("fx-linux-disk0.qcow2")} --diskspec vdb,snapshot=external,file=${DIR}/${layer("fx-linux-disk1.qcow2")} --diskspec sda,snapshot=no`,
		);
		const r = rig({ xml: TWO_DISKS, table: { [key]: {} } });
		const made = await r.backup.beginBackupSnapshot("fx-linux", ID, [
			"vda",
			"vdb",
		]);
		expect(made).toEqual({
			id: ID,
			disks: [
				{
					target: "vda",
					base: "fx-linux-disk0.qcow2",
					basePath: `${DIR}/fx-linux-disk0.qcow2`,
					overlay: layer("fx-linux-disk0.qcow2"),
				},
				{
					target: "vdb",
					base: "fx-linux-disk1.qcow2",
					basePath: `${DIR}/fx-linux-disk1.qcow2`,
					overlay: layer("fx-linux-disk1.qcow2"),
				},
			],
		});
		const call = r.calls.find((c) => c[0] === "snapshot-create-as") ?? [];
		expect(call).toContain("--atomic");
		expect(call).toContain("--no-metadata");
		expect(call).toContain("--disk-only");
		expect(call).not.toContain("--quiesce");
		// the snapshot comes after the support checks and before the pool is looked at again
		expect(names(r.calls).at(-1)).toBe("pool-refresh");
	});

	test("a disk that is not a target is left out of the snapshot", async () => {
		const key = create(
			`--diskspec vda,snapshot=external,file=${DIR}/${layer("fx-linux-disk0.qcow2")} --diskspec vdb,snapshot=no --diskspec sda,snapshot=no`,
		);
		const r = rig({ xml: TWO_DISKS, table: { [key]: {} } });
		const made = await r.backup.beginBackupSnapshot("fx-linux", ID, ["vda"]);
		expect(made.disks.map((d) => d.target)).toEqual(["vda"]);
	});

	test("a failing snapshot deletes the layers of the run and rethrows", async () => {
		const key = create(
			`--diskspec vda,snapshot=external,file=${DIR}/${layer("fx-linux-disk0.qcow2")} --diskspec sda,snapshot=no`,
		);
		const r = rig({
			volList: volList("fx-linux-disk0.qcow2", layer("fx-linux-disk0.qcow2")),
			table: {
				[key]: { code: 1, stderr: "error: internal error: snapshot failed\n" },
				[`vol-delete --pool neo-vms --vol ${layer("fx-linux-disk0.qcow2")}`]:
					{},
			},
		});
		await expect(
			r.backup.beginBackupSnapshot("fx-linux", ID, ["vda"]),
		).rejects.toMatchObject({ message: "internal error: snapshot failed" });
		expect(r.calls).toContainEqual([
			"vol-delete",
			"--pool",
			"neo-vms",
			"--vol",
			layer("fx-linux-disk0.qcow2"),
		]);
	});

	test("a failed call whose snapshot libvirt made all the same deletes nothing", async () => {
		const key = create(
			`--diskspec vda,snapshot=external,file=${DIR}/${layer("fx-linux-disk0.qcow2")} --diskspec sda,snapshot=no`,
		);
		const r = rig({
			volList: volList("fx-linux-disk0.qcow2", layer("fx-linux-disk0.qcow2")),
			table: {
				"dumpxml --domain fx-linux": [
					{ stdout: FILE_DISK },
					{
						stdout: layered(FILE_DISK, [
							{
								base: "fx-linux-disk0.qcow2",
								active: layer("fx-linux-disk0.qcow2"),
							},
						]),
					},
				],
				[key]: { code: 1, stderr: "error: timed out\n" },
				// the definitions name the layer now: whatever virsh said, a file a machine uses stays
				[`dumpxml --domain ${UUID}`]: {
					stdout: layered(FILE_DISK, [
						{
							base: "fx-linux-disk0.qcow2",
							active: layer("fx-linux-disk0.qcow2"),
						},
					]),
				},
			},
		});
		await expect(
			r.backup.beginBackupSnapshot("fx-linux", ID, ["vda"]),
		).rejects.toThrow("timed out");
		expect(names(r.calls)).not.toContain("vol-delete");
	});
});

describe("endBackupSnapshot", () => {
	const overlay0 = layer("fx-linux-disk0.qcow2");
	const onLayer = layered(FILE_DISK, [
		{ base: "fx-linux-disk0.qcow2", active: overlay0 },
	]);
	const commit = `blockcommit --domain fx-linux vda --active --pivot --wait --base ${DIR}/fx-linux-disk0.qcow2`;
	const deleted = `vol-delete --pool neo-vms --vol ${overlay0}`;

	test("merges with an explicit base, then deletes the layer", async () => {
		const r = rig({
			table: {
				"dumpxml --domain fx-linux": [
					{ stdout: onLayer },
					{ stdout: FILE_DISK },
				],
				"vol-list --pool neo-vms": [
					{ stdout: volList("fx-linux-disk0.qcow2", overlay0) },
					{ stdout: volList("fx-linux-disk0.qcow2", overlay0) },
				],
				[commit]: {},
				[deleted]: {},
			},
		});
		expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("merged");
		const order = r.calls.map((c) => c.join(" "));
		expect(order.indexOf(commit)).toBeGreaterThan(-1);
		expect(order.indexOf(deleted)).toBeGreaterThan(order.indexOf(commit));
	});

	test("a merge that was left behind (its virsh was killed) is aborted before the new one", async () => {
		const abort = "blockjob --domain fx-linux vda --abort";
		const r = rig({
			table: {
				"dumpxml --domain fx-linux": [
					{ stdout: onLayer },
					{ stdout: FILE_DISK },
				],
				"blockjob --domain fx-linux vda --raw": {
					stdout: " type=Active Block Commit\n bandwidth=0\n",
				},
				[abort]: {},
				"vol-list --pool neo-vms": {
					stdout: volList("fx-linux-disk0.qcow2", overlay0),
				},
				[commit]: {},
				[deleted]: {},
			},
		});
		expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("merged");
		const order = r.calls.map((c) => c.join(" "));
		expect(order.indexOf(abort)).toBeGreaterThan(-1);
		expect(order.indexOf(commit)).toBeGreaterThan(order.indexOf(abort));
	});

	// Two merges of one layer (seen on a real host: neod's recovery merged while a driver merged). The first pivots between
	// the second one's look and its call, and libvirt then answers the second in these words.
	const over = {
		code: 1,
		stderr: `error: invalid argument: could not find image '${DIR}/fx-linux-disk0.qcow2' beneath '${DIR}/fx-linux-disk0.qcow2' in chain for 'vda'`,
	};
	const pivoted = (table: Record<string, Entry> = {}) =>
		rig({
			table: {
				// the look before the merge sees the layer; every later one sees the disk the other merge left
				"dumpxml --domain fx-linux": [
					{ stdout: onLayer },
					{ stdout: FILE_DISK },
				],
				"vol-list --pool neo-vms": {
					stdout: volList("fx-linux-disk0.qcow2", overlay0),
				},
				[commit]: over,
				[deleted]: {},
				...table,
			},
		});

	test("a merge that ended between the look and the call is seen on the machine; its file is left to who merged", async () => {
		const r = pivoted();
		expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("merged");
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	test("the caller that read the disk is told that it was not their merge", async () => {
		const r = pivoted();
		expect(await r.backup.endBackupSnapshot("fx-linux", ID, ["vda"])).toBe(
			"part",
		);
	});

	test("a job that ended before it could be aborted counts the same", async () => {
		const r = pivoted({
			"blockjob --domain fx-linux vda --raw": {
				stdout: " type=Active Block Commit\n bandwidth=0\n",
			},
			"blockjob --domain fx-linux vda --abort": {
				code: 1,
				stderr: "error: Requested operation is not valid: no active job",
			},
		});
		expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("merged");
		expect(names(r.calls)).not.toContain("blockcommit");
	});

	test("the same words while the disk is still on its layer are a failure", async () => {
		const r = pivoted({ "dumpxml --domain fx-linux": { stdout: onLayer } });
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({ message: over.stderr.slice("error: ".length) });
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	test("a machine that is off by then proves nothing: its definition could have been written by hand", async () => {
		const r = pivoted({
			"domstate --domain fx-linux --reason": [
				{ stdout: "running (booted)\n" },
				{ stdout: "shut off (destroyed)\n" },
			],
		});
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "INTERNAL" });
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	test("of two disks, only the layer that was merged here is deleted", async () => {
		const overlay1 = layer("fx-linux-disk1.qcow2");
		const both = layered(TWO_DISKS, [
			{ base: "fx-linux-disk0.qcow2", active: overlay0 },
			{ base: "fx-linux-disk1.qcow2", active: overlay1 },
		]);
		const second = `blockcommit --domain fx-linux vdb --active --pivot --wait --base ${DIR}/fx-linux-disk1.qcow2`;
		const deleted1 = `vol-delete --pool neo-vms --vol ${overlay1}`;
		const r = pivoted({
			"dumpxml --domain fx-linux": [
				{ stdout: both },
				{
					stdout: layered(TWO_DISKS, [
						{ base: "fx-linux-disk1.qcow2", active: overlay1 },
					]),
				},
				{ stdout: TWO_DISKS },
			],
			"vol-list --pool neo-vms": {
				stdout: volList(
					"fx-linux-disk0.qcow2",
					"fx-linux-disk1.qcow2",
					overlay0,
					overlay1,
				),
			},
			[second]: {},
			[deleted1]: {},
		});
		expect(
			await r.backup.endBackupSnapshot("fx-linux", ID, ["vda", "vdb"]),
		).toBe("part");
		const done = r.calls.map((c) => c.join(" "));
		expect(done).toContain(second);
		expect(done).toContain(deleted1);
		expect(done).not.toContain(deleted);
	});

	test("a definition of the next start that still names the layer keeps the layer's file", async () => {
		const r = rig({
			inactive: onLayer,
			table: {
				"dumpxml --domain fx-linux": [
					{ stdout: onLayer },
					{ stdout: FILE_DISK },
				],
				"vol-list --pool neo-vms": {
					stdout: volList("fx-linux-disk0.qcow2", overlay0),
				},
				[commit]: {},
				[deleted]: {},
			},
		});
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	test("a second end finds nothing to merge", async () => {
		const r = rig();
		expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("nothing");
		expect(names(r.calls)).not.toContain("blockcommit");
	});

	test("stray volumes of the run stay: the recovery removes them", async () => {
		const r = rig({
			volList: volList("fx-linux-disk0.qcow2", overlay0),
			table: { [deleted]: {} },
		});
		expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("nothing");
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	test("a disk on the layer of another run is CONFLICT and nothing runs", async () => {
		const xml = layered(FILE_DISK, [
			{
				base: "fx-linux-disk0.qcow2",
				active: layer("fx-linux-disk0.qcow2", OTHER),
			},
		]);
		const r = rig({ xml });
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(names(r.calls)).not.toContain("blockcommit");
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	test("a disk with a snapshot of the owner on top of the layer is CONFLICT", async () => {
		const topped = (disk: number) => ({
			base: `fx-linux-disk${disk}.qcow2`,
			active: `fx-linux-disk${disk}.neo-bk-${ID}.mine`,
			chain: [
				layer(`fx-linux-disk${disk}.qcow2`),
				`fx-linux-disk${disk}.qcow2`,
			],
		});
		const r = rig({ xml: layered(TWO_DISKS, [topped(0), topped(1)]) });
		const refused = await r.backup
			.endBackupSnapshot("fx-linux", ID)
			.catch((error: Error & { code?: string }) => error);
		expect(refused).toMatchObject({ code: "CONFLICT" });
		// a `--disk-only` snapshot makes a file on every disk: each is named at once
		expect((refused as Error).message).toContain(
			'"sudo virsh -c qemu:///system blockcommit fx-linux vda --shallow --active --pivot --wait" (then the same with vdb)',
		);
		expect(names(r.calls)).not.toContain("blockcommit");
	});

	test("a disk without a layer of neod's is named beside the way out", async () => {
		const xml = layered(TWO_DISKS, [
			{
				base: "fx-linux-disk0.qcow2",
				active: `fx-linux-disk0.neo-bk-${ID}.mine`,
				chain: [layer("fx-linux-disk0.qcow2"), "fx-linux-disk0.qcow2"],
			},
		]);
		await expect(
			rig({ xml }).backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({
			message: expect.stringContaining("without a layer of neod's: vdb"),
		});
	});

	test("a machine neod left paused is not told to start it", async () => {
		const xml = layered(FILE_DISK, [
			{
				base: "fx-linux-disk0.qcow2",
				active: "mine.qcow2",
				chain: [layer("fx-linux-disk0.qcow2"), "fx-linux-disk0.qcow2"],
			},
		]);
		// neod's merge mark: it started the machine only to merge, so it is on as far as a command for its owner goes
		const marked = FILE_DISK.replace(
			"<devices>",
			`<metadata><neomerge:merge xmlns:neomerge="urn:neod:backup-merge" run="${ID}"/></metadata><devices>`,
		);
		const r = rig({ xml, inactive: marked, state: "paused (unknown)" });
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({
			message: expect.not.stringContaining("start fx-linux"),
		});
	});

	test("a machine that was off is told to start it, also when only the running look finds the file", async () => {
		const plain = {
			base: "fx-linux-disk1.qcow2",
			active: layer("fx-linux-disk1.qcow2"),
		};
		const off = layered(TWO_DISKS, [
			{
				base: "fx-linux-disk0.qcow2",
				active: "mine.qcow2",
				chained: false,
			},
			{ ...plain, chained: false },
		]);
		const running = layered(TWO_DISKS, [
			{
				base: "fx-linux-disk0.qcow2",
				active: "mine.qcow2",
				chain: [layer("fx-linux-disk0.qcow2"), "fx-linux-disk0.qcow2"],
			},
			plain,
		]);
		const r = rig({
			state: "shut off (shutdown)",
			table: {
				"dumpxml --domain fx-linux": [{ stdout: off }, { stdout: running }],
				"dumpxml --domain fx-linux --inactive": { stdout: FILE_DISK },
				"vol-dumpxml --pool neo-vms --vol mine.qcow2": {
					code: 1,
					stderr: "error: Storage volume not found\n",
				},
				[`vol-dumpxml --pool neo-vms --vol ${plain.active}`]: {
					stdout: `<volume><backingStore><path>${DIR}/fx-linux-disk1.qcow2</path></backingStore></volume>`,
				},
				"start --domain fx-linux --paused": {},
				"destroy --domain fx-linux": {},
				[`metadata --domain fx-linux --uri urn:neod:backup-merge --key neomerge --set <merge run='${ID}'/> --config`]:
					{},
				"metadata --domain fx-linux --uri urn:neod:backup-merge --config --remove":
					{},
			},
		});
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({
			message: expect.stringContaining(
				'"sudo virsh -c qemu:///system start fx-linux"',
			),
		});
		expect(names(r.calls)).toContain("destroy");
		expect(names(r.calls)).not.toContain("blockcommit");
	});

	test("a layer whose base is not the file it was made from is CONFLICT", async () => {
		const xml = layered(FILE_DISK, [
			{
				base: "fx-linux-disk0.qcow2",
				active: overlay0,
				chain: ["other-disk.qcow2"],
			},
		]);
		const r = rig({ xml });
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(names(r.calls)).not.toContain("blockcommit");
	});

	test("a disk that is still on its layer after the merge is an error, and the layer stays", async () => {
		const r = rig({
			table: {
				"dumpxml --domain fx-linux": { stdout: onLayer },
				[commit]: {},
			},
		});
		await expect(
			r.backup.endBackupSnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(names(r.calls)).not.toContain("vol-delete");
	});

	describe("a machine that is off", () => {
		const stoppedXml = layered(FILE_DISK, [
			{ base: "fx-linux-disk0.qcow2", active: overlay0, chained: false },
		]);
		const stopped = (extra: Record<string, Entry> = {}) =>
			rig({
				state: "shut off (shutdown)",
				table: {
					"dumpxml --domain fx-linux": [
						{ stdout: stoppedXml },
						{ stdout: onLayer },
						{ stdout: FILE_DISK },
					],
					"dumpxml --domain fx-linux --inactive": { stdout: FILE_DISK },
					[`vol-dumpxml --pool neo-vms --vol ${overlay0}`]: {
						stdout: `<volume><name>${overlay0}</name><backingStore><path>${DIR}/fx-linux-disk0.qcow2</path><format type='qcow2'/></backingStore></volume>`,
					},
					"start --domain fx-linux --paused": {},
					"destroy --domain fx-linux": {},
					[`metadata --domain fx-linux --uri urn:neod:backup-merge --key neomerge --set <merge run='${ID}'/> --config`]:
						{},
					"metadata --domain fx-linux --uri urn:neod:backup-merge --config --remove":
						{},
					"vol-list --pool neo-vms": {
						stdout: volList("fx-linux-disk0.qcow2", overlay0),
					},
					[commit]: {},
					[deleted]: {},
					...extra,
				},
			});

		test("starts paused, merges, destroys, in that order, then deletes the layer", async () => {
			const r = stopped();
			expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("merged");
			const order = names(r.calls).filter((n) =>
				["start", "blockcommit", "destroy", "vol-delete"].includes(n ?? ""),
			);
			expect(order).toEqual(["start", "blockcommit", "destroy", "vol-delete"]);
		});

		test("a merge that fails after the start still destroys the machine", async () => {
			const r = stopped({
				[commit]: { code: 1, stderr: "error: block job failed\n" },
			});
			await expect(
				r.backup.endBackupSnapshot("fx-linux", ID),
			).rejects.toMatchObject({ message: "block job failed" });
			expect(r.calls).toContainEqual(["destroy", "--domain", "fx-linux"]);
			expect(names(r.calls)).not.toContain("vol-delete");
		});

		test("a machine that is off and on no layer is not started", async () => {
			const r = rig({ state: "shut off (shutdown)" });
			expect(await r.backup.endBackupSnapshot("fx-linux", ID)).toBe("nothing");
			expect(names(r.calls)).not.toContain("start");
		});
	});
});

describe("backupOverlayBytes", () => {
	test("sums the allocation of the layers of the run", async () => {
		const xml = layered(TWO_DISKS, [
			{ base: "fx-linux-disk0.qcow2", active: layer("fx-linux-disk0.qcow2") },
			{ base: "fx-linux-disk1.qcow2", active: layer("fx-linux-disk1.qcow2") },
		]);
		const r = rig({
			xml,
			table: {
				"domblkinfo --domain fx-linux vda": {
					stdout:
						"Capacity:       10737418240\nAllocation:     200704\nPhysical:       200704\n",
				},
				"domblkinfo --domain fx-linux vdb": {
					stdout:
						"Capacity:       10737418240\nAllocation:     1048576\nPhysical:       1048576\n",
				},
			},
		});
		expect(await r.backup.backupOverlayBytes("fx-linux", ID)).toBe(1_249_280);
	});

	test("a disk on no layer of the run counts nothing", async () => {
		const r = rig();
		expect(await r.backup.backupOverlayBytes("fx-linux", ID)).toBe(0);
	});
});

describe("backupOverlays", () => {
	test("lists the layer of a stopped machine with its name, and a stray one with no machine", async () => {
		const overlay0 = layer("fx-linux-disk0.qcow2");
		const stray = layer("gone-disk0.qcow2", OTHER);
		const xml = layered(FILE_DISK, [
			{ base: "fx-linux-disk0.qcow2", active: overlay0, chained: false },
		]);
		const r = rig({
			volList: volList(
				"fx-linux-disk0.qcow2",
				overlay0,
				stray,
				`fx-linux-disk0.neo-au-0f1e2d3c-4b5a.qcow2`,
				`${overlay0.replace(".qcow2", ".mine.qcow2")}`,
			),
			table: {
				"list --all --uuid --name": { stdout: `${UUID} fx-linux\n` },
				[`dumpxml --domain ${UUID}`]: { stdout: xml },
				[`dumpxml --domain ${UUID} --inactive`]: { stdout: xml },
				[`vol-dumpxml --pool neo-vms --vol ${overlay0}`]: {
					stdout: "<volume/>",
				},
			},
		});
		expect(await r.backup.backupOverlays()).toEqual([
			{ id: ID, volume: overlay0, machine: "fx-linux" },
			{ id: OTHER, volume: stray, machine: null },
		]);
	});

	test("a definition that cannot be read fails the answer: a layer is never called unused on a guess", async () => {
		const overlay0 = layer("fx-linux-disk0.qcow2");
		const r = rig({
			volList: volList("fx-linux-disk0.qcow2", overlay0),
			table: {
				"list --all --uuid --name": { stdout: `${UUID} fx-linux\n` },
				[`dumpxml --domain ${UUID}`]: {
					code: 1,
					stderr: "error: cannot acquire state change lock\n",
				},
			},
		});
		await expect(r.backup.backupOverlays()).rejects.toMatchObject({
			code: "UNAVAILABLE",
		});
	});

	test("nothing in the pool and nothing in a definition is an empty list", async () => {
		const r = rig();
		expect(await r.backup.backupOverlays()).toEqual([]);
	});
});

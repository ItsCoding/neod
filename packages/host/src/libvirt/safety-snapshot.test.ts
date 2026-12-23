import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { createDomains } from "./domains.js";
import { createSafetySnapshot, overlayName } from "./safety-snapshot.js";
import { createVirsh } from "./virsh.js";

// The libvirt calls of the auto-update safety snapshot, as the AU0 spike on the NUC verified them
// (docs/superpowers/specs/auto-update-au0-spike.md, "The exact sequence AU2 implements").

const fixture = readFileSync(
	new URL(
		"../../test/fixtures/libvirt/dumpxml-linux-uefi.xml",
		import.meta.url,
	),
	"utf8",
);

const DIR = "/var/lib/libvirt/images/neo-vms";
/** neo defines file disks; the fixture is an older machine with pool volumes. */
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
const RAW_DISK = FILE_DISK.replace(
	"<driver name='qemu' type='qcow2' discard='unmap'/>",
	"<driver name='qemu' type='raw' discard='unmap'/>",
);
/** The disk as libvirt shows a running machine: the active file and the chain behind it, outermost first. */
const onChain = (active: string, chain: string[]) =>
	FILE_DISK.replace(
		`<source file='${DIR}/fx-linux-disk0.qcow2'/>`,
		`<source file='${DIR}/${active}'/>${chain.reduceRight(
			(inner, file) =>
				`<backingStore type='file'><format type='qcow2'/><source file='${DIR}/${file}'/>${inner}</backingStore>`,
			"<backingStore/>",
		)}`,
	);
const OVERLAY_DISK = onChain(
	"fx-linux-disk0.neo-au-0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0.qcow2",
	["fx-linux-disk0.qcow2"],
);
const TWO_DISKS = FILE_DISK.replace(
	"<controller type='scsi'",
	`<disk type='file' device='disk'>
      <driver name='qemu' type='qcow2'/>
      <source file='${DIR}/fx-linux-disk1.qcow2'/>
      <target dev='vdb' bus='virtio'/>
    </disk>
    <controller type='scsi'`,
);

type Reply = { code?: number; stdout?: string; stderr?: string };

const ID = "0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0";
const OVERLAY = `fx-linux-disk0.neo-au-${ID}.qcow2`;

function rig(
	opts: {
		xml?: string;
		state?: string;
		dominfo?: string;
		snapshots?: string;
		table?: Record<string, Reply>;
	} = {},
) {
	const calls: string[][] = [];
	const inputs: string[] = [];
	const table: Record<string, Reply> = {
		"dumpxml --domain fx-linux": { stdout: opts.xml ?? FILE_DISK },
		"dumpxml --domain fx-linux --inactive": { stdout: opts.xml ?? FILE_DISK },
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
		"snapshot-create-as --domain fx-linux --name neo-au-0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0 --disk-only --atomic --no-metadata --diskspec vda,snapshot=external,file=/var/lib/libvirt/images/neo-vms/fx-linux-disk0.neo-au-0f1e2d3c-4b5a-4968-8776-a5b4c3d2e1f0.qcow2 --diskspec sda,snapshot=no":
			{},
		"pool-refresh --pool neo-vms": {},
		"vol-list --pool neo-vms": {
			stdout: ` Name   Path\n-----------\n fx-linux-disk0.qcow2   ${DIR}/fx-linux-disk0.qcow2\n ${OVERLAY}   ${DIR}/${OVERLAY}\n other.neo-au-aaaaaaaa.qcow2   ${DIR}/other.neo-au-aaaaaaaa.qcow2\n`,
		},
		[`vol-delete --pool neo-vms --vol ${OVERLAY}`]: {},
		"define --file /dev/stdin": {},
		"blockcommit --domain fx-linux vda --active --pivot --wait": {},
		...opts.table,
	};
	const exec: HostExec = async (_file, args, execOpts) => {
		const argv = args.slice(2);
		calls.push(argv);
		if (execOpts?.input !== undefined) inputs.push(execOpts.input);
		const hit = table[argv.join(" ")];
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
	return { calls, inputs, safety: createSafetySnapshot(virsh, domains) };
}

const commandNames = (calls: string[][]) => calls.map((c) => c[0]);

describe("overlayName", () => {
	test("is the disk's volume without its extension, a marker and the run id", () => {
		expect(overlayName("vm-disk0.qcow2", ID)).toBe(
			`vm-disk0.neo-au-${ID}.qcow2`,
		);
	});
});

describe("safetySupport", () => {
	test("a qcow2 machine with one disk in the machine pool is supported", async () => {
		expect(await rig().safety.safetySupport("fx-linux")).toEqual({ ok: true });
	});

	test("a raw disk is refused with a reason", async () => {
		const r = await rig({ xml: RAW_DISK }).safety.safetySupport("fx-linux");
		expect(r).toMatchObject({ ok: false });
		expect(r.ok === false && r.reason).toContain("qcow2");
	});

	test("several writable disks are refused", async () => {
		const r = await rig({ xml: TWO_DISKS }).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("several");
	});

	test("a machine that already runs on a safety overlay is refused (never one on top of another)", async () => {
		const r = rig({ xml: OVERLAY_DISK });
		const support = await r.safety.safetySupport("fx-linux");
		expect(support).toMatchObject({ ok: false, leftover: true });
		expect(support.ok === false && support.reason).toContain(
			"already has a safety snapshot",
		);
		await expect(r.safety.safetySnapshot("fx-linux", ID)).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		expect(commandNames(r.calls)).not.toContain("snapshot-create-as");
	});

	test("a machine that a backup is reading (on a backup layer) is refused, and it is not a safety leftover", async () => {
		const xml = onChain("fx-linux-disk0.neo-bk-abc123def456.qcow2", [
			"fx-linux-disk0.qcow2",
		]);
		const r = rig({ xml });
		const support = await r.safety.safetySupport("fx-linux");
		expect(support).toMatchObject({ ok: false });
		expect(support.ok === false && support.reason).toBe(
			"a backup is reading fx-linux's disks",
		);
		expect(support).not.toHaveProperty("leftover");
		await expect(r.safety.safetySnapshot("fx-linux", ID)).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		expect(commandNames(r.calls)).not.toContain("snapshot-create-as");
	});

	test("a disk or drive name that could add an option to the snapshot command (a comma, an equals sign) is refused", async () => {
		const volume = FILE_DISK.replaceAll(
			"fx-linux-disk0.qcow2",
			"fx,file=x.qcow2",
		);
		const target = FILE_DISK.replace(
			"<target dev='vda' bus='virtio'/>",
			"<target dev='vda,snapshot=no' bus='virtio'/>",
		);
		const cdrom = FILE_DISK.replace(
			"<target dev='sda' bus='scsi'/>",
			"<target dev='sda,x=y' bus='scsi'/>",
		);
		for (const xml of [volume, target, cdrom]) {
			const r = rig({ xml });
			const support = await r.safety.safetySupport("fx-linux");
			expect(support.ok).toBe(false);
			expect(support.ok === false && support.reason).toContain("name");
			await expect(
				r.safety.safetySnapshot("fx-linux", ID),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(commandNames(r.calls)).not.toContain("snapshot-create-as");
		}
	});

	test("a shareable writable disk is refused (another machine may write to it; a merge would corrupt it)", async () => {
		const xml = FILE_DISK.replace(
			"<target dev='vda' bus='virtio'/>",
			"<target dev='vda' bus='virtio'/><shareable/>",
		);
		const r = rig({ xml });
		const support = await r.safety.safetySupport("fx-linux");
		expect(support.ok === false && support.reason).toContain("shareable");
		await expect(r.safety.safetySnapshot("fx-linux", ID)).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		expect(commandNames(r.calls)).not.toContain("snapshot-create-as");
	});

	test("a TPM that is not an emulated one (a passthrough device) is refused: its state cannot be copied", async () => {
		const tpm = (backend: string) =>
			FILE_DISK.replace(
				"<controller type='scsi'",
				`<tpm model='tpm-crb'>${backend}</tpm><controller type='scsi'`,
			);
		const passthrough = await rig({
			xml: tpm(
				"<backend type='passthrough'><device path='/dev/tpm0'/></backend>",
			),
		}).safety.safetySupport("fx-linux");
		expect(passthrough.ok).toBe(false);
		expect(passthrough.ok === false && passthrough.reason).toContain("TPM");
		expect(passthrough.ok === false && passthrough.reason).toContain(
			"passthrough",
		);
		// an emulated one (swtpm) has state the helper copies
		expect(
			await rig({
				xml: tpm("<backend type='emulator' version='2.0'/>"),
			}).safety.safetySupport("fx-linux"),
		).toEqual({ ok: true });
	});

	test("UEFI variables that are not where the helper copies them from are refused", async () => {
		const xml = FILE_DISK.replace(
			"/var/lib/libvirt/qemu/nvram/fx-linux_VARS.qcow2",
			"/srv/vms/fx-linux_VARS.qcow2",
		);
		const r = await rig({ xml }).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("UEFI");
		expect(r.ok === false && r.reason).toContain("/var/lib/libvirt/qemu/nvram");
	});

	test("a machine on a safety overlay names the run it belongs to, even when a snapshot of the owner exists", async () => {
		const plain = await rig({ xml: OVERLAY_DISK }).safety.safetySupport(
			"fx-linux",
		);
		expect(plain).toMatchObject({
			ok: false,
			leftover: true,
			leftoverId: ID,
		});
		const withSnapshot = await rig({
			xml: OVERLAY_DISK,
			snapshots: "mine\n",
		}).safety.safetySupport("fx-linux");
		expect(withSnapshot).toMatchObject({ ok: false, leftover: true });
	});

	test("a disk on top of neod's overlay (an external snapshot of the owner) is a leftover with no run id", async () => {
		const xml = onChain(`fx-linux-disk0.neo-au-${ID}.mine.qcow2`, [
			OVERLAY,
			"fx-linux-disk0.qcow2",
		]);
		const support = await rig({ xml }).safety.safetySupport("fx-linux");
		expect(support).toMatchObject({ ok: false, leftover: true });
		expect(support.ok === false && support.leftoverId).toBeUndefined();
	});

	test("an existing snapshot is refused", async () => {
		const r = await rig({ snapshots: "before\n" }).safety.safetySupport(
			"fx-linux",
		);
		expect(r.ok === false && r.reason).toContain("snapshots");
	});

	test("a managed save image is refused", async () => {
		const r = await rig({
			dominfo: "Persistent: yes\nManaged save: yes\n",
		}).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("saved state");
	});

	test("a transient machine is refused", async () => {
		const r = await rig({
			dominfo: "Persistent: no\nManaged save: no\n",
		}).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("persistent");
	});

	test("a disk outside the machine pool (a NAS share, another path) is refused", async () => {
		const xml = FILE_DISK.replace(
			`${DIR}/fx-linux-disk0.qcow2`,
			"/mnt/nas/fx-linux-disk0.qcow2",
		);
		const r = await rig({ xml }).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("machine storage");
	});

	test("a machine defined with pool volumes (an older neod) is refused", async () => {
		const r = await rig({ xml: fixture }).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("older version");
	});

	test("UEFI variables stored raw are refused", async () => {
		const xml = FILE_DISK.replace(
			"format='qcow2'>/var/lib",
			"format='raw'>/var/lib",
		);
		const r = await rig({ xml }).safety.safetySupport("fx-linux");
		expect(r.ok === false && r.reason).toContain("UEFI");
	});

	test("a hostile name is INVALID and asks libvirt nothing", async () => {
		const r = rig();
		for (const bad of ["-x", "../x", "a\nb", "x".repeat(201)])
			await expect(r.safety.safetySupport(bad)).rejects.toMatchObject({
				code: "INVALID",
			});
		expect(r.calls).toEqual([]);
	});
});

describe("safetySnapshot", () => {
	test("runs the AU0 sequence: save the definition, then the disk-only external snapshot with no metadata, each other drive snapshot=no", async () => {
		const r = rig();
		const claimed: string[][] = [];
		const made = await r.safety.safetySnapshot("fx-linux", ID, {
			// HOLDINGS rule 3: the overlay is claimed before libvirt makes it
			claim: async (volumes) => {
				claimed.push([...volumes]);
				expect(commandNames(r.calls)).not.toContain("snapshot-create-as");
			},
		});
		expect(claimed).toEqual([[OVERLAY]]);
		expect(made).toEqual({
			id: ID,
			overlays: [OVERLAY],
			savedXml: FILE_DISK,
		});
		const names = r.calls.map((c) => c.join(" "));
		const saved = names.indexOf("dumpxml --domain fx-linux --inactive");
		const create = names.findIndex((c) => c.startsWith("snapshot-create-as"));
		expect(saved).toBeGreaterThanOrEqual(0);
		expect(create).toBeGreaterThan(saved);
		expect(r.calls[create]).toEqual([
			"snapshot-create-as",
			"--domain",
			"fx-linux",
			"--name",
			`neo-au-${ID}`,
			"--disk-only",
			"--atomic",
			"--no-metadata",
			"--diskspec",
			`vda,snapshot=external,file=${DIR}/${OVERLAY}`,
			"--diskspec",
			"sda,snapshot=no",
		]);
		// the new file becomes visible to the pool
		expect(names).toContain("pool-refresh --pool neo-vms");
	});

	test("works on a stopped machine too (libvirt makes the overlay offline)", async () => {
		const r = rig({ state: "shut off (shutdown)" });
		expect((await r.safety.safetySnapshot("fx-linux", ID)).overlays).toEqual([
			OVERLAY,
		]);
	});

	// a virsh that was killed says nothing about libvirtd, which may still switch the disk to the overlay
	// these words reach Home in the failed run, which shows 119 characters of them after its own 32
	test.each([
		[
			"a lost connection",
			"error: End of file while reading data\n",
			"libvirt gave no answer; the VM may still move to a safety layer. Run it again to check",
		],
		["a refusal", "error: internal error: no space\n", "no space"],
	])(
		"a snapshot call that fails with %s deletes nothing and says what it means",
		async (_what, stderr, said) => {
			const r = rig({
				table: {
					[`snapshot-create-as --domain fx-linux --name neo-au-${ID} --disk-only --atomic --no-metadata --diskspec vda,snapshot=external,file=${DIR}/${OVERLAY} --diskspec sda,snapshot=no`]:
						{ code: 1, stderr },
				},
			});
			await expect(r.safety.safetySnapshot("fx-linux", ID)).rejects.toThrow(
				said,
			);
			expect(commandNames(r.calls)).not.toContain("vol-delete");
		},
	);

	test("an unsupported machine is CONFLICT and nothing is created", async () => {
		const r = rig({ xml: TWO_DISKS });
		await expect(r.safety.safetySnapshot("fx-linux", ID)).rejects.toMatchObject(
			{ code: "CONFLICT" },
		);
		expect(commandNames(r.calls)).not.toContain("snapshot-create-as");
	});

	test("a hostile run id is INVALID", async () => {
		const r = rig();
		for (const bad of ["", "../x", "a b", "-x", "x".repeat(65), "A;B"])
			await expect(
				r.safety.safetySnapshot("fx-linux", bad),
			).rejects.toMatchObject({ code: "INVALID" });
		expect(r.calls).toEqual([]);
	});
});

describe("revertSafetySnapshot", () => {
	test("a running machine is refused with CONFLICT and nothing is changed", async () => {
		const r = rig();
		await expect(
			r.safety.revertSafetySnapshot("fx-linux", ID, FILE_DISK),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(commandNames(r.calls)).not.toContain("define");
		expect(commandNames(r.calls)).not.toContain("vol-delete");
	});

	test("a stopped machine: define the saved definition first, then delete the overlay files (and only ours)", async () => {
		const r = rig({ state: "shut off (destroyed)" });
		await r.safety.revertSafetySnapshot("fx-linux", ID, FILE_DISK);
		const names = r.calls.map((c) => c.join(" "));
		const define = names.indexOf("define --file /dev/stdin");
		const del = names.indexOf(`vol-delete --pool neo-vms --vol ${OVERLAY}`);
		expect(define).toBeGreaterThanOrEqual(0);
		expect(del).toBeGreaterThan(define);
		expect(r.inputs).toEqual([FILE_DISK]);
		expect(names.filter((c) => c.startsWith("vol-delete"))).toEqual([
			`vol-delete --pool neo-vms --vol ${OVERLAY}`,
		]);
	});

	test("a machine the owner starts while the revert works is not left without its disk: the state is read again right before the overlay is deleted", async () => {
		let states = 0;
		const calls: string[] = [];
		const exec: HostExec = async (_f, args) => {
			const argv = args.slice(2).join(" ");
			calls.push(argv);
			const t: Record<string, string> = {
				"dumpxml --domain fx-linux": OVERLAY_DISK,
				"pool-refresh --pool neo-vms": "",
				"vol-list --pool neo-vms": ` Name   Path\n-----------\n ${OVERLAY}   ${DIR}/${OVERLAY}\n`,
				"define --file /dev/stdin": "",
				[`vol-delete --pool neo-vms --vol ${OVERLAY}`]: "",
			};
			if (argv === "domstate --domain fx-linux --reason") {
				states += 1;
				return {
					code: 0,
					stdout:
						states === 1 ? "shut off (destroyed)\n" : "running (booted)\n",
					stderr: "",
				};
			}
			return t[argv] !== undefined
				? { code: 0, stdout: t[argv], stderr: "" }
				: { code: 1, stdout: "", stderr: `error: unscripted: ${argv}` };
		};
		const virsh = createVirsh(exec);
		const safety = createSafetySnapshot(virsh, createDomains(virsh));
		await expect(
			safety.revertSafetySnapshot("fx-linux", ID, FILE_DISK),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(calls.some((c) => c.startsWith("vol-delete"))).toBe(false);
	});

	test("a machine that sits on the overlay of another run is refused before anything is defined or deleted", async () => {
		const other =
			"fx-linux-disk0.neo-au-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.qcow2";
		const r = rig({
			state: "shut off (destroyed)",
			xml: onChain(other, ["fx-linux-disk0.qcow2"]),
		});
		await expect(
			r.safety.revertSafetySnapshot("fx-linux", ID, FILE_DISK),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(commandNames(r.calls)).not.toContain("define");
		expect(commandNames(r.calls)).not.toContain("vol-delete");
	});

	test("a machine on this run's own overlay, or already back on its base, is reverted", async () => {
		for (const xml of [OVERLAY_DISK, FILE_DISK]) {
			const r = rig({ state: "shut off (destroyed)", xml });
			await r.safety.revertSafetySnapshot("fx-linux", ID, FILE_DISK);
			expect(commandNames(r.calls)).toContain("define");
		}
	});

	test("a saved definition of another machine is refused before anything is defined", async () => {
		const r = rig({ state: "shut off (destroyed)" });
		const other = FILE_DISK.replace(
			"<uuid>6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61</uuid>",
			"<uuid>11111111-2222-4333-8444-555555555555</uuid>",
		);
		await expect(
			r.safety.revertSafetySnapshot("fx-linux", ID, other),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(commandNames(r.calls)).not.toContain("define");
	});

	test("a saved definition that still points at an overlay is refused", async () => {
		const r = rig({ state: "shut off (destroyed)" });
		const bad = FILE_DISK.replace(
			`${DIR}/fx-linux-disk0.qcow2`,
			`${DIR}/${OVERLAY}`,
		);
		await expect(
			r.safety.revertSafetySnapshot("fx-linux", ID, bad),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(commandNames(r.calls)).not.toContain("define");
	});

	test("a hostile id is INVALID", async () => {
		const r = rig({ state: "shut off (destroyed)" });
		await expect(
			r.safety.revertSafetySnapshot("fx-linux", "../x", FILE_DISK),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

describe("releaseSafetySnapshot", () => {
	test("commits the overlay into the base with an active blockcommit and pivot, then deletes the overlay", async () => {
		// before the commit the disk lives in the overlay, after it in the base again
		let committed = false;
		const overlayXml = OVERLAY_DISK;
		const r = rig({ xml: overlayXml });
		const exec: HostExec = async (_f, args) => {
			const argv = args.slice(2).join(" ");
			r.calls.push(args.slice(2));
			if (argv === "dumpxml --domain fx-linux")
				return {
					code: 0,
					stdout: committed ? FILE_DISK : overlayXml,
					stderr: "",
				};
			if (argv.startsWith("blockcommit")) {
				committed = true;
				return { code: 0, stdout: "", stderr: "" };
			}
			const t: Record<string, string> = {
				"domstate --domain fx-linux --reason": "running (booted)\n",
				"snapshot-list --domain fx-linux --name": "\n",
				"pool-refresh --pool neo-vms": "",
				"vol-list --pool neo-vms": ` Name   Path\n-----------\n fx-linux-disk0.qcow2   ${DIR}/fx-linux-disk0.qcow2\n ${OVERLAY}   ${DIR}/${OVERLAY}\n`,
				[`vol-delete --pool neo-vms --vol ${OVERLAY}`]: "",
			};
			return t[argv] !== undefined
				? { code: 0, stdout: t[argv], stderr: "" }
				: { code: 1, stdout: "", stderr: `error: unscripted: ${argv}` };
		};
		const virsh = createVirsh(exec);
		const safety = createSafetySnapshot(virsh, createDomains(virsh));
		r.calls.length = 0;
		await safety.releaseSafetySnapshot("fx-linux", ID);
		const names = r.calls.map((c) => c.join(" "));
		const commit = names.indexOf(
			"blockcommit --domain fx-linux vda --active --pivot --wait",
		);
		const del = names.indexOf(`vol-delete --pool neo-vms --vol ${OVERLAY}`);
		expect(commit).toBeGreaterThanOrEqual(0);
		expect(del).toBeGreaterThan(commit);
	});

	test("a stopped machine cannot be committed live: CONFLICT, the overlay stays", async () => {
		const r = rig({ state: "shut off (destroyed)", xml: OVERLAY_DISK });
		await expect(
			r.safety.releaseSafetySnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(commandNames(r.calls)).not.toContain("blockcommit");
		expect(commandNames(r.calls)).not.toContain("vol-delete");
	});

	test("a stopped machine says it must run, even when its persistent definition has no backing chain (M-3)", async () => {
		// the inactive definition of a machine on an overlay: the disk is the overlay file, with no <backingStore> under it
		const noChain = FILE_DISK.replace(
			`<source file='${DIR}/fx-linux-disk0.qcow2'/>`,
			`<source file='${DIR}/${OVERLAY}'/>`,
		);
		const r = rig({ state: "shut off (destroyed)", xml: noChain });
		const error = await r.safety
			.releaseSafetySnapshot("fx-linux", ID)
			.catch((e: unknown) => e);
		expect(error).toMatchObject({ code: "CONFLICT" });
		expect((error as Error).message).toContain("must be running");
		expect(commandNames(r.calls)).not.toContain("blockcommit");
		expect(commandNames(r.calls)).not.toContain("vol-delete");
	});

	test("when the disk is still the overlay after the commit, nothing is deleted", async () => {
		const overlayXml = OVERLAY_DISK;
		const r = rig({ xml: overlayXml });
		await expect(
			r.safety.releaseSafetySnapshot("fx-linux", ID),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(commandNames(r.calls)).not.toContain("vol-delete");
	});

	test("a hostile id is INVALID", async () => {
		const r = rig();
		await expect(
			r.safety.releaseSafetySnapshot("fx-linux", "a;b"),
		).rejects.toMatchObject({ code: "INVALID" });
	});

	describe("only neod's own overlay is merged", () => {
		const refused = async (opts: Parameters<typeof rig>[0]) => {
			const r = rig(opts);
			await expect(
				r.safety.releaseSafetySnapshot("fx-linux", ID),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(commandNames(r.calls)).not.toContain("blockcommit");
			expect(commandNames(r.calls)).not.toContain("vol-delete");
		};

		test("a snapshot of the owner (listed by libvirt) stops the merge", async () => {
			await refused({ xml: OVERLAY_DISK, snapshots: "mine\n" });
		});

		test("an external snapshot of the owner on top of the overlay stops the merge", async () => {
			await refused({
				xml: onChain(`fx-linux-disk0.neo-au-${ID}.mine.qcow2`, [
					OVERLAY,
					"fx-linux-disk0.qcow2",
				]),
			});
		});

		test("the overlay of another run stops the merge", async () => {
			const other =
				"fx-linux-disk0.neo-au-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee.qcow2";
			await refused({ xml: onChain(other, ["fx-linux-disk0.qcow2"]) });
		});

		test("an overlay whose chain is not shown (no backing file known) stops the merge", async () => {
			await refused({
				xml: FILE_DISK.replace(
					`${DIR}/fx-linux-disk0.qcow2`,
					`${DIR}/${OVERLAY}`,
				),
			});
		});
	});
});

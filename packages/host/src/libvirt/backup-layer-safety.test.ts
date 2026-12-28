import { describe, expect, test } from "vitest";
import type { HostExec } from "../ports.js";
import { MergeRefused } from "./backup-layer.js";
import { createBackupSnapshot } from "./backup-snapshot.js";
import { createDomains } from "./domains.js";
import { qcow2Header } from "./qcow2-fixture.js";
import { createVirsh } from "./virsh.js";

// The rule that guards a machine's data: a layer file is deleted only when libvirt has just said that no machine (running or
// defined) uses it and no snapshot call can still be running for it. A small libvirtd with a state stands in: it can switch a
// disk to its layer late (after the virsh that asked was killed), and it keeps the domain metadata neod marks a merge with.

const DIR = "/var/lib/libvirt/images/neo-vms";
const ID = "abc123def456";
const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
const OTHER_UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a62";
const BASE = "web-disk0.qcow2";
const LAYER = `web-disk0.neo-bk-${ID}.qcow2`;
const MARK_URI = "urn:neod:backup-merge";

interface Disk {
	/** A name in the machine pool, or a path somewhere else. */
	active: string;
	/** The `<driver type>`; qcow2 when not said. */
	format?: string;
	/** The files behind it, as a running machine's live definition shows them. */
	chain: string[];
}
interface Domain {
	name: string;
	uuid: string;
	state: "running" | "paused" | "shut off";
	live: Disk;
	next: Disk;
	mark: string | null;
	control: string;
	managedSave: boolean;
	/** What `snapshot-list --name` answers. */
	snapshots: string;
	/** What `blockjob --raw` answers: empty when no block job runs. */
	job: string;
}

type Outcome = "ok" | "killed" | "lost" | "refused";

const at = (file: string) => (file.startsWith("/") ? file : `${DIR}/${file}`);
const xmlOf = (d: Domain, disk: Disk, withChain: boolean) =>
	`<domain type='kvm'><name>${d.name}</name><uuid>${d.uuid}</uuid>
  ${d.mark ? `<metadata><neomerge:merge xmlns:neomerge="${MARK_URI}" run="${d.mark}"/></metadata>` : ""}
  <memory unit='KiB'>1048576</memory><vcpu>1</vcpu><os><type arch='aarch64' machine='virt'>hvm</type></os>
  <devices><disk type='file' device='disk'><driver name='qemu' type='${disk.format ?? "qcow2"}'/><source file='${at(disk.active)}'/>${
		withChain
			? disk.chain.reduceRight(
					(inner, file) =>
						`<backingStore type='file'><format type='qcow2'/><source file='${at(file)}'/>${inner}</backingStore>`,
					"<backingStore/>",
				)
			: ""
	}<target dev='vda' bus='virtio'/></disk></devices></domain>`;

function libvirtd() {
	const domains: Domain[] = [];
	/** The volumes of the pool, with the file each leans on. */
	const volumes = new Map<string, { backing: string | null; head: Buffer }>();
	const calls: string[] = [];
	/** Files the pool has not seen: they are there after a `pool-refresh`. */
	const hidden = new Set<string>();
	const behaviour: {
		snapshot: Outcome;
		start: Outcome;
		/** Runs on every wait of neod: a test lets libvirtd finish late here. */
		onWait: (n: number) => void;
		unreadable: string | null;
		/** A clone or a transfer runs in the pool: libvirt refuses to refresh it. */
		busyPool?: boolean;
		unreadableVolume?: string;
		/** Another merge gets to the disk first: what it leaves behind, after which `blockcommit` is refused. */
		overtaken?: () => void;
	} = { snapshot: "ok", start: "ok", onWait: () => {}, unreadable: null };
	let waits = 0;

	const add = (name: string, over: Partial<Domain> = {}): Domain => {
		const disk = { active: `${name}-disk0.qcow2`, chain: [] as string[] };
		const domain: Domain = {
			name,
			uuid: name === "web" ? UUID : OTHER_UUID,
			state: "running",
			live: { ...disk },
			next: { ...disk },
			mark: null,
			control: "ok",
			managedSave: false,
			snapshots: "",
			job: "",
			...over,
		};
		domains.push(domain);
		if (!volumes.has(disk.active))
			volumes.set(disk.active, { backing: null, head: qcow2Header({}) });
		return domain;
	};
	const layerFile = (backing: string, head = qcow2Header({ backing })) => ({
		backing,
		head,
	});
	/** What libvirtd does when it gets to the snapshot: the layer exists and both definitions name it. */
	const switchToLayer = (d: Domain) => {
		volumes.set(LAYER, layerFile(BASE));
		d.live = { active: LAYER, chain: [BASE] };
		d.next = { active: LAYER, chain: [BASE] };
	};
	/** A machine already on the layer. */
	const onLayer = (name = "web", over: Partial<Domain> = {}) => {
		const d = add(name, over);
		switchToLayer(d);
		return d;
	};

	const reply = (stdout = "") => ({ code: 0, stdout, stderr: "" });
	const fail = (stderr: string) => ({ code: 1, stdout: "", stderr });
	const end = (outcome: Outcome) => {
		if (outcome === "killed")
			throw Object.assign(new Error("virsh did not finish in time"), {
				code: "UNAVAILABLE",
			});
		if (outcome === "lost")
			return fail(
				"error: End of file while reading data: Input/output error\n",
			);
		if (outcome === "refused")
			return fail("error: internal error: snapshot failed\n");
		return reply();
	};

	/** Volumes libvirt cannot open. */
	const broken = new Set<string>();

	const exec: HostExec = async (_file, args) => {
		const argv = args.slice(2);
		calls.push(argv.join(" "));
		const flag = (name: string) => argv[argv.indexOf(name) + 1] as string;
		const dom = () => {
			const ref = flag("--domain");
			return domains.find((d) => d.name === ref || d.uuid === ref);
		};
		const command = argv[0];
		// an error that is not "no such volume"
		if (command === "vol-dumpxml" && broken.has(flag("--vol")))
			return fail("error: cannot open volume: Permission denied\n");
		if (command === "list") {
			if (argv.includes("--all"))
				return reply(domains.map((d) => `${d.uuid} ${d.name}`).join("\n"));
			return reply(
				domains
					.filter((d) => d.state !== "shut off")
					.map((d) => d.uuid)
					.join("\n"),
			);
		}
		if (command === "pool-refresh") {
			if (behaviour.busyPool)
				return fail(
					"error: internal error: pool 'neo-vms' has asynchronous jobs running\n",
				);
			hidden.clear();
			return reply();
		}
		if (command === "pool-list") return reply("neo-iso\nneo-vms\n");
		if (command === "vol-list")
			return reply(
				` Name   Path\n-----------\n${[...volumes.keys()]
					.filter((v) => !hidden.has(v))
					.map((v) => ` ${v}   ${DIR}/${v}`)
					.join("\n")}\n`,
			);
		if (command === "vol-dumpxml") {
			// by name in the machine pool, or by path: any pool that knows the file answers
			const key = flag("--vol").replace(`${DIR}/`, "");
			const volume = hidden.has(key) ? undefined : volumes.get(key);
			if (!volume) return fail("error: Storage volume not found\n");
			if (behaviour.unreadableVolume === key)
				return fail("error: internal error: cannot read the volume\n");
			const under = volume.backing?.startsWith(".")
				? volume.backing
				: volume.backing && at(volume.backing);
			return reply(
				`<volume><name>${key}</name><allocation unit='bytes'>4096</allocation>${under ? `<backingStore><path>${under}</path></backingStore>` : ""}</volume>`,
			);
		}
		if (command === "vol-delete")
			return volumes.delete(flag("--vol"))
				? reply()
				: fail("error: Storage volume not found\n");
		const d = dom();
		if (!d) return fail("error: failed to get domain\n");
		if (command === "domstate")
			return reply(
				`${d.state}${d.state === "paused" ? " (user)" : " (booted)"}\n`,
			);
		if (command === "dominfo")
			return reply(
				`Persistent: yes\nManaged save: ${d.managedSave ? "yes" : "no"}\n`,
			);
		if (command === "snapshot-list") return reply(d.snapshots);
		if (command === "domcontrol")
			return d.state === "shut off"
				? fail(
						"error: Requested operation is not valid: domain is not running\n",
					)
				: reply(`${d.control}\n`);
		if (command === "dumpxml") {
			if (behaviour.unreadable === d.name)
				return fail("error: cannot acquire state change lock\n");
			const inactive = argv.includes("--inactive");
			const off = d.state === "shut off";
			return reply(
				xmlOf(d, inactive || off ? d.next : d.live, !inactive && !off),
			);
		}
		if (command === "snapshot-create-as") {
			// the pool learns of a new file by a refresh only
			if (behaviour.busyPool) hidden.add(LAYER);
			if (behaviour.snapshot === "ok") switchToLayer(d);
			return end(behaviour.snapshot);
		}
		if (command === "metadata") {
			d.mark = argv.includes("--remove")
				? null
				: (/run='([^']+)'/.exec(flag("--set"))?.[1] ?? null);
			return reply();
		}
		if (command === "start") {
			const out = end(behaviour.start);
			if (behaviour.start === "ok") {
				d.state = "paused";
				d.live = { active: d.next.active, chain: [...d.next.chain] };
				if (d.live.active === LAYER) d.live.chain = [BASE];
			}
			return out;
		}
		if (command === "destroy") {
			if (d.state === "shut off")
				return fail(
					"error: Requested operation is not valid: domain is not running\n",
				);
			d.state = "shut off";
			return reply();
		}
		if (command === "blockjob") {
			if (!argv.includes("--abort")) return reply(d.job);
			d.job = "";
			return reply();
		}
		if (command === "blockcommit") {
			if (behaviour.overtaken) {
				behaviour.overtaken();
				return fail("error: block job already active\n");
			}
			d.live = { active: BASE, chain: [] };
			d.next = { active: BASE, chain: [] };
			return reply();
		}
		return fail(`error: unscripted: ${argv.join(" ")}\n`);
	};
	const virsh = createVirsh(exec);
	const backup = createBackupSnapshot(virsh, createDomains(virsh), {
		readHead: async (_pool, volume) => {
			const found = volumes.get(volume);
			if (!found) throw new Error("no such volume");
			return found.head;
		},
		wait: async () => {
			behaviour.onWait(++waits);
		},
	});
	return {
		backup,
		calls,
		broken,
		behaviour,
		volumes,
		hidden,
		domains,
		add,
		onLayer,
		switchToLayer,
		layerFile,
		waits: () => waits,
		ran: (command: string) => calls.filter((c) => c.startsWith(`${command} `)),
	};
}

/** A qcow2 layer whose L1 table has one entry: something was written into it. */
function written(): Buffer {
	const head = qcow2Header({ backing: BASE });
	head.writeUInt32BE(2, 36);
	head.writeBigUInt64BE(0x8000n, 40);
	head.writeBigUInt64BE(0x8000000000050000n, 0x8008);
	return head;
}

describe("a snapshot whose answer never came", () => {
	test.each(["killed", "lost"] as const)(
		"virsh %s: nothing is deleted, the layer is waited for, and a late switch is merged",
		async (outcome) => {
			const l = libvirtd();
			const web = l.add("web");
			l.behaviour.snapshot = outcome;
			// libvirtd makes the file first and switches the disk a while later
			l.volumes.set(LAYER, l.layerFile(BASE));
			l.behaviour.onWait = (n) => {
				if (n === 3) l.switchToLayer(web);
			};
			await expect(
				l.backup.beginBackupSnapshot("web", ID, ["vda"]),
			).rejects.toThrow();
			expect(l.waits()).toBe(3);
			expect(l.ran("vol-delete")).toEqual([]);
			expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
			expect(web.live.active).toBe(BASE);
		},
	);

	test("and when the switch never shows, the file stays, also after the end of the run", async () => {
		const l = libvirtd();
		l.add("web");
		l.behaviour.snapshot = "killed";
		l.volumes.set(LAYER, l.layerFile(BASE));
		await expect(
			l.backup.beginBackupSnapshot("web", ID, ["vda"]),
		).rejects.toThrow("did not finish in time");
		// about a minute of looking
		expect(l.waits()).toBe(30);
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("nothing");
		expect(l.ran("vol-delete")).toEqual([]);
		expect(l.volumes.has(LAYER)).toBe(true);
	});

	test("an error libvirt answered with removes the layer, unless some definition still names it", async () => {
		const l = libvirtd();
		l.add("web");
		l.behaviour.snapshot = "refused";
		l.volumes.set(LAYER, l.layerFile(BASE));
		// another machine was given the file by hand
		l.add("db", {
			state: "shut off",
			next: { active: LAYER, chain: [] },
			live: { active: LAYER, chain: [] },
		});
		await expect(
			l.backup.beginBackupSnapshot("web", ID, ["vda"]),
		).rejects.toThrow("snapshot failed");
		expect(l.waits()).toBe(0);
		expect(l.ran("vol-delete")).toEqual([]);
	});

	test("an end that finds no disk on the layer deletes nothing: the file is the recovery's", async () => {
		const l = libvirtd();
		l.add("web");
		l.volumes.set(LAYER, l.layerFile(BASE));
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("nothing");
		expect(l.ran("vol-delete")).toEqual([]);
	});
});

describe("removeBackupLayer", () => {
	const drop = (l: ReturnType<typeof libvirtd>, remove = true) =>
		l.backup.removeBackupLayer(LAYER, { remove });
	const stray = (head?: Buffer) => {
		const l = libvirtd();
		l.add("web");
		l.volumes.set(LAYER, l.layerFile(BASE, head));
		return l;
	};

	test("an empty layer nobody uses: said first, removed when asked", async () => {
		const l = stray();
		expect(await drop(l, false)).toBe("empty");
		expect(l.volumes.has(LAYER)).toBe(true);
		expect(await drop(l)).toBe("removed");
		expect(l.volumes.has(LAYER)).toBe(false);
	});

	test("a layer something was written into is never removed", async () => {
		const l = stray(written());
		expect(await drop(l)).toBe("data");
		expect(l.ran("vol-delete")).toEqual([]);
	});

	test("a file that is no qcow2 image counts as holding data", async () => {
		const l = stray(Buffer.from("something else"));
		expect(await drop(l)).toBe("data");
	});

	test("a definition of the next start that names it, or a disk that leans on it, keeps it", async () => {
		const next = stray();
		next.add("db", {
			state: "running",
			next: { active: LAYER, chain: [] },
		});
		expect(await drop(next)).toBe("used");

		const leaning = stray();
		leaning.volumes.set("db-own.qcow2", {
			backing: LAYER,
			head: qcow2Header({ backing: LAYER }),
		});
		leaning.add("db", {
			state: "shut off",
			next: { active: "db-own.qcow2", chain: [] },
			live: { active: "db-own.qcow2", chain: [] },
		});
		expect(await drop(leaning)).toBe("used");
		expect(leaning.ran("vol-delete")).toEqual([]);
	});

	test.each(["occupied (31.2s)", "background job", "error (monitor)"])(
		"while libvirt says a machine is %s, a snapshot call may still be running: it stays",
		async (control) => {
			const l = stray();
			l.add("db", { control });
			expect(await drop(l)).toBe("busy");
			expect(l.ran("vol-delete")).toEqual([]);
		},
	);

	// neod's own look at a machine's counters is a job of a split second
	test("a machine that is busy for a moment only does not keep the layer", async () => {
		const l = stray();
		const db = l.add("db", { control: "occupied (0.0s)" });
		l.behaviour.onWait = (n) => {
			if (n === 2) db.control = "ok";
		};
		expect(await drop(l)).toBe("removed");
	});

	test("a definition that cannot be read deletes nothing", async () => {
		const l = stray();
		l.behaviour.unreadable = "web";
		await expect(drop(l)).rejects.toMatchObject({ code: "UNAVAILABLE" });
		expect(l.ran("vol-delete")).toEqual([]);
	});

	test.each([
		"web-disk0.qcow2",
		`web-disk0.neo-au-${ID}.qcow2`,
		"../x.neo-bk-abc123def456.qcow2",
	])("%s is not a layer of a backup", async (volume) => {
		const l = stray();
		await expect(
			l.backup.removeBackupLayer(volume, { remove: true }),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(l.calls).toEqual([]);
	});
});

describe("backupOverlays", () => {
	test("names a layer a definition names and the pool does not have, so that the machine on it is seen", async () => {
		const l = libvirtd();
		l.onLayer();
		l.volumes.delete(LAYER);
		expect(await l.backup.backupOverlays()).toEqual([
			{ id: ID, volume: LAYER, machine: "web" },
		]);
	});

	test("names a machine that still carries the mark of a merge, without a layer", async () => {
		const l = libvirtd();
		l.add("web", { state: "paused", mark: ID });
		expect(await l.backup.backupOverlays()).toEqual([
			{ id: ID, volume: null, machine: "web" },
		]);
	});
});

describe("a machine that was off", () => {
	const off = (over: Partial<Domain> = {}) => {
		const l = libvirtd();
		const web = l.onLayer("web", { state: "shut off", ...over });
		return { l, web };
	};

	test("is marked before it is started, and the mark goes when it is off again", async () => {
		const { l, web } = off();
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
		const order = l.calls
			.map((c) => c.split(" ")[0])
			.filter((c) => ["metadata", "start", "destroy"].includes(c ?? ""));
		expect(order).toEqual(["metadata", "start", "destroy", "metadata"]);
		expect(web.state).toBe("shut off");
		expect(web.mark).toBeNull();
	});

	test("a run that ended between the start and the merge: the next one merges and puts the machine back off", async () => {
		const { l, web } = off({ state: "paused", mark: ID });
		web.live = { active: LAYER, chain: [BASE] };
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
		expect(web.state).toBe("shut off");
		expect(web.mark).toBeNull();
		expect(l.volumes.has(LAYER)).toBe(false);
	});

	test("a run that ended between the merge and the destroy: the machine is destroyed and the merged layer goes", async () => {
		const l = libvirtd();
		const web = l.add("web", { state: "paused", mark: ID });
		l.volumes.set(LAYER, l.layerFile(BASE, written()));
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
		expect(web.state).toBe("shut off");
		expect(web.mark).toBeNull();
		expect(l.volumes.has(LAYER)).toBe(false);
	});

	test("a start whose answer never came keeps the mark, so that a late start is put back off", async () => {
		const { l, web } = off();
		l.behaviour.start = "killed";
		await expect(l.backup.endBackupSnapshot("web", ID)).rejects.toThrow(
			"did not finish in time",
		);
		expect(web.mark).toBe(ID);
		// libvirtd got to it after all
		web.state = "paused";
		web.live = { active: LAYER, chain: [BASE] };
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
		expect(web.state).toBe("shut off");
		expect(web.mark).toBeNull();
	});

	test("a start libvirt refused takes the mark back and leaves the layer", async () => {
		const { l, web } = off();
		l.behaviour.start = "refused";
		await expect(l.backup.endBackupSnapshot("web", ID)).rejects.toThrow();
		expect(web.mark).toBeNull();
		expect(l.volumes.has(LAYER)).toBe(true);
	});

	test("a machine the owner paused has no mark and stays paused", async () => {
		const l = libvirtd();
		const web = l.onLayer("web", { state: "paused" });
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
		expect(web.state).toBe("paused");
		expect(l.ran("destroy")).toEqual([]);
	});

	test("a marked machine the owner has resumed is theirs: merged live, not destroyed", async () => {
		const l = libvirtd();
		const web = l.onLayer("web", { mark: ID });
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
		expect(web.state).toBe("running");
		expect(web.mark).toBeNull();
		expect(l.ran("destroy")).toEqual([]);
	});

	test("with a saved state it is not started: the state would be lost", async () => {
		const { l } = off({ managedSave: true });
		await expect(l.backup.endBackupSnapshot("web", ID)).rejects.toMatchObject({
			code: "CONFLICT",
		});
		expect(l.ran("start")).toEqual([]);
	});
});

// `snapshot-create-as --disk-only` by hand puts a file of the owner's on top of the layer. The way out is told whole, in
// commands that work in neod's Terminal: the login user's plain virsh is the session's, and sees no machine
describe("a file of the owner's on top of the layer", () => {
	const SUDO = "sudo virsh -c qemu:///system";
	const long = `m${"a".repeat(63)}`;

	const topped = (
		name: string,
		state: "running" | "shut off",
		file = `web-disk0.neo-bk-${ID}.mine`,
	) => {
		const l = libvirtd();
		const d = l.onLayer(name, { state });
		l.volumes.set(file, l.layerFile(LAYER));
		d.live = { active: file, chain: [LAYER, BASE] };
		d.next = { active: file, chain: [LAYER, BASE] };
		return l;
	};
	const said = async (
		l: ReturnType<typeof libvirtd>,
		name: string,
	): Promise<string> => {
		const error = await l.backup
			.endBackupSnapshot(name, ID)
			.catch((e: Error & { code?: string }) => e);
		expect(error).toMatchObject({ code: "CONFLICT" });
		expect([...l.ran("blockcommit"), ...l.ran("start")]).toEqual([]);
		return (error as Error).message;
	};
	// a machine that is off is started first: there is nothing to merge into without it
	const wayOut = (ref: string, state: "running" | "shut off") => [
		...(state === "shut off" ? [`"${SUDO} start ${ref}"`] : []),
		`"${SUDO} blockcommit ${ref} vda --shallow --active --pivot --wait"`,
		`"${SUDO} snapshot-list ${ref}"`,
		`"${SUDO} snapshot-delete ${ref} NAME --metadata"`,
	];

	test.each([
		["running", `web-disk0.neo-bk-${ID}.mine`],
		["shut off", `web-disk0.neo-bk-${ID}.mine`],
		// a file the owner named themselves says nothing by its name
		["shut off", "mine.qcow2"],
		// and need not be in neod's pool
		["shut off", "/srv/own/mine.qcow2"],
	] as const)(
		"%s, file %s: the same way out, whole for a long name",
		async (state, file) => {
			const message = await said(topped(long, state, file), long);
			for (const command of wayOut(long, state))
				expect(message).toContain(command);
			expect(message.includes("virsh -c qemu:///system start ")).toBe(
				state === "shut off",
			);
			// Home takes 900 characters of a reason
			expect(message.length).toBeLessThanOrEqual(900);
		},
	);

	test("is found however many files lie in between", async () => {
		const l = topped("web", "shut off", "f1.qcow2");
		for (let n = 2; n <= 40; n++)
			l.volumes.set(`f${n}.qcow2`, l.layerFile(`f${n - 1}.qcow2`));
		const d = l.domains[0];
		if (d) d.next = d.live = { active: "f40.qcow2", chain: [] };
		await said(l, "web");
	});

	test("is found when the pool has not seen it yet", async () => {
		const l = topped("web", "shut off", "mine.qcow2");
		l.hidden.add("mine.qcow2");
		await said(l, "web");
	});

	test("a name a shell would take apart is replaced by the machine's id", async () => {
		const message = await said(
			topped("my old server", "running"),
			"my old server",
		);
		for (const command of wayOut(OTHER_UUID, "running"))
			expect(message).toContain(command);
	});
});

// an empty layer can be under a file made by hand, and that machine does not start without it
describe("a machine whose disk files cannot be followed to the end", () => {
	const OUT = "/srv/own/mine.qcow2";
	/** An empty (or `head`) layer in the pool, and a machine that is off on the file `disk`. */
	const setup = (
		disk: Partial<Disk> & { active: string },
		volume?: { backing: string | null },
		head?: Buffer,
	) => {
		const l = libvirtd();
		l.add("web");
		l.volumes.set(LAYER, l.layerFile(BASE, head));
		if (volume)
			l.volumes.set(disk.active, { ...volume, head: qcow2Header({}) });
		const on = { chain: [], ...disk };
		l.add("db", { state: "shut off", live: on, next: on });
		return l;
	};
	const drop = (l: ReturnType<typeof libvirtd>) =>
		l.backup.removeBackupLayer(LAYER, { remove: true });

	test.each([
		["a file no pool knows", OUT],
		["a file of the pool that is gone", "gone.qcow2"],
	])("%s: the layer stays, and the machine is named", async (_what, file) => {
		const l = setup({ active: file });
		expect(await drop(l)).toEqual({ unread: ["db"] });
		expect(l.ran("vol-delete")).toEqual([]);
		expect(l.volumes.has(LAYER)).toBe(true);
	});

	test("a layer that holds data is not said to be unused either", async () => {
		expect(await drop(setup({ active: OUT }, undefined, written()))).toEqual({
			unread: ["db"],
		});
	});

	// what a second box tells of its layers (`vm.layer.list`): one that looks unused may lie under such a machine
	test("the list of layers names it beside them", async () => {
		const l = setup({ active: OUT });
		expect(await l.backup.backupLayers()).toEqual({
			layers: [{ id: ID, volume: LAYER, machine: null }],
			unread: ["db"],
		});
		expect(await l.backup.backupOverlays()).toEqual([
			{ id: ID, volume: LAYER, machine: null },
		]);
	});

	test("a file another pool knows says what it leans on", async () => {
		const leaning = setup({ active: OUT }, { backing: LAYER });
		expect(await drop(leaning)).toBe("used");
		// so the machine is found on the layer, and Home can tell the way out
		expect((await leaning.backup.backupOverlays())[0]?.machine).toBe("db");
		expect(await drop(setup({ active: OUT }, { backing: null }))).toBe(
			"removed",
		);
	});

	test("a file that names the one under it relatively keeps it", async () => {
		const l = setup({ active: "mine.qcow2" }, { backing: `./${LAYER}` });
		expect(await drop(l)).toBe("used");
	});

	test("a file outside the pool that libvirt cannot open does not stop the look", async () => {
		const l = setup({ active: OUT });
		l.broken.add(OUT);
		expect(await drop(l)).toEqual({ unread: ["db"] });
		// a file of the machine pool that cannot be asked about still ends it
		l.broken.add("web-disk0.qcow2");
		l.add("other", { live: { active: BASE, chain: [] } });
		await expect(drop(l)).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("a raw disk leans on nothing, wherever it is", async () => {
		expect(await drop(setup({ active: "/dev/sdz", format: "raw" }))).toBe(
			"removed",
		);
	});
});

// an internal snapshot made by hand while the machine is on the layer lives in the layer's file
test.each(["running", "shut off"] as const)(
	"a %s machine with a snapshot made meanwhile is not merged: it would go with the layer",
	async (state) => {
		const l = libvirtd();
		l.onLayer("web", { state, snapshots: "mine\n" });
		await expect(l.backup.endBackupSnapshot("web", ID)).rejects.toMatchObject({
			code: "CONFLICT",
			// a snapshot whose file the owner has just merged is only dropped from the list
			message: expect.stringMatching(
				/"sudo virsh -c qemu:\/\/\/system snapshot-list web".*"sudo virsh -c qemu:\/\/\/system snapshot-delete web NAME".*if you have just merged its file, add --metadata/,
			),
		});
		expect([...l.ran("blockcommit"), ...l.ran("start")]).toEqual([]);
		expect(l.ran("vol-delete")).toEqual([]);
		expect(l.volumes.has(LAYER)).toBe(true);
	},
);

// the job names the disks it put on layers: a file that was written into while it was read must not become a backup
describe("an end that is told which disks were switched", () => {
	test("all of them on their layers: merged", async () => {
		const l = libvirtd();
		l.onLayer();
		expect(await l.backup.endBackupSnapshot("web", ID, ["vda"])).toBe("merged");
	});

	// `blockcommit` works on one disk at a time: vdb went back to its base by hand
	test("one of them no longer on its layer: the rest is merged, and the answer says so", async () => {
		const l = libvirtd();
		const web = l.onLayer();
		expect(await l.backup.endBackupSnapshot("web", ID, ["vda", "vdb"])).toBe(
			"part",
		);
		expect(web.live.active).toBe(BASE);
		expect(l.volumes.has(LAYER)).toBe(false);
	});

	// somebody else commits into the base: without --pivot the disk still sits on its layer
	test("a block job that is not this run's: merged, and the answer says so", async () => {
		const l = libvirtd();
		const web = l.onLayer("web", { job: "type=Active Block Commit\n" });
		expect(await l.backup.endBackupSnapshot("web", ID, ["vda"])).toBe("part");
		expect(web.live.active).toBe(BASE);
	});

	// another merge got there first: `blockcommit` is refused and the running disk is on its base
	test("a merge somebody else finished first is told at once, also when the call then fails", async () => {
		const l = libvirtd();
		const web = l.onLayer();
		l.behaviour.overtaken = () => {
			// the saved definition still names the layer, so the call ends with a refusal further down
			web.live = { active: BASE, chain: [] };
		};
		await expect(
			l.backup.endBackupSnapshot("web", ID, ["vda"], {
				overtaken: () => l.calls.push("overtaken vda"),
			}),
		).rejects.toThrow();
		expect(l.ran("overtaken")).toEqual(["overtaken vda"]);
	});

	// a failed merge is tried again: it must not count as a merge somebody else did, or the second try's backup is refused
	test("a merge that fails with the disk still on its layer is not told as somebody else's", async () => {
		const l = libvirtd();
		l.onLayer();
		l.behaviour.overtaken = () => {};
		await expect(
			l.backup.endBackupSnapshot("web", ID, ["vda"], {
				overtaken: () => l.calls.push("overtaken vda"),
			}),
		).rejects.toThrow();
		expect(l.ran("overtaken")).toEqual([]);
	});

	// the recovery names no disks: a job it finds is a merge of neod's that was cut
	test("without names a job that is there is aborted and the merge is whole", async () => {
		const l = libvirtd();
		l.onLayer("web", { job: "type=Active Block Commit\n" });
		expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
	});

	// a caller that tries again after a failed merge keeps the first verdict: it has to have it before anything is merged
	test.each([
		["all of them on their layers", ["vda"], "judged true"],
		["one of them not on its layer", ["vda", "vdb"], "judged false"],
	])(
		"the verdict is told before the first disk is merged: %s",
		async (_when, targets, told) => {
			const l = libvirtd();
			l.onLayer();
			await l.backup.endBackupSnapshot("web", ID, targets, {
				judged: (whole) => l.calls.push(`judged ${whole}`),
			});
			expect(l.ran("judged")).toEqual([told]);
			const merge = l.calls.findIndex((c) => c.startsWith("blockcommit "));
			expect(merge).toBeGreaterThan(l.calls.indexOf(told));
		},
	);
});

// the merge is done at that point: the file stays for the recovery, the backup is not thrown away
test("a merge stands when libvirt cannot say what another machine uses", async () => {
	const l = libvirtd();
	l.onLayer();
	l.add("db", { state: "shut off" });
	l.behaviour.unreadable = "db";
	expect(await l.backup.endBackupSnapshot("web", ID)).toBe("merged");
	expect(l.ran("vol-delete")).toEqual([]);
	expect(l.volumes.has(LAYER)).toBe(true);
});

// libvirt refuses a refresh of the pool while a clone or a transfer runs in it
describe("while libvirt refuses to refresh the pool", () => {
	test("a layer the pool knows is listed with its size and merged", async () => {
		const l = libvirtd();
		const web = l.onLayer();
		l.behaviour.busyPool = true;
		expect(await l.backup.backupLayerVolumes()).toEqual([
			{ volume: LAYER, allocationBytes: 4096 },
		]);
		expect(await l.backup.endBackupSnapshot("web", ID, ["vda"])).toBe("merged");
		expect(web.live.active).toBe(BASE);
		expect(l.volumes.has(LAYER)).toBe(false);
		expect(l.waits()).toBe(0);
	});

	// only a file the pool knows can be deleted, and a merged layer left behind would look like one with data for good
	test("a layer made meanwhile is deleted after the merge, once the pool has learnt of it", async () => {
		const l = libvirtd();
		l.add("web");
		l.behaviour.busyPool = true;
		await l.backup.beginBackupSnapshot("web", ID, ["vda"]);
		expect(await l.backup.backupLayerVolumes()).toEqual([]);
		l.behaviour.onWait = (n) => {
			if (n === 3) l.behaviour.busyPool = false;
		};
		expect(await l.backup.endBackupSnapshot("web", ID, ["vda"])).toBe("merged");
		expect(l.waits()).toBe(3);
		expect(l.volumes.has(LAYER)).toBe(false);
	});

	test("the wait for the pool ends, and the merge stands", async () => {
		const l = libvirtd();
		l.add("web");
		l.behaviour.busyPool = true;
		await l.backup.beginBackupSnapshot("web", ID, ["vda"]);
		expect(await l.backup.endBackupSnapshot("web", ID, ["vda"])).toBe("merged");
		expect(l.waits()).toBe(120);
		expect(l.volumes.has(LAYER)).toBe(true);
	});

	// a unit that is to stop does not sit out a long clone: the merge is done, only the file of the layer stays
	test("a caller that gives up ends the wait for the pool, and the merge stands", async () => {
		const l = libvirtd();
		l.add("web");
		l.behaviour.busyPool = true;
		await l.backup.beginBackupSnapshot("web", ID, ["vda"]);
		expect(
			await l.backup.endBackupSnapshot("web", ID, ["vda"], {
				giveUp: () => l.waits() >= 2,
			}),
		).toBe("merged");
		expect(l.waits()).toBe(2);
		expect(l.volumes.has(LAYER)).toBe(true);
	});

	test("a merge the driver will never do is said so", async () => {
		const l = libvirtd();
		l.onLayer("web", { managedSave: true, state: "shut off" });
		await expect(l.backup.endBackupSnapshot("web", ID)).rejects.toBeInstanceOf(
			MergeRefused,
		);
	});

	test("a layer whose size libvirt cannot say is listed without one", async () => {
		const l = libvirtd();
		l.onLayer();
		l.behaviour.unreadableVolume = LAYER;
		expect(await l.backup.backupLayerVolumes()).toEqual([
			{ volume: LAYER, allocationBytes: null },
		]);
	});

	test("a layer that is gone by the time it is looked at is left out", async () => {
		const l = libvirtd();
		l.onLayer();
		l.hidden.add(LAYER);
		l.behaviour.busyPool = true;
		expect(await l.backup.backupLayerVolumes()).toEqual([]);
	});
});

describe("a running machine on a base image", () => {
	test("is not read in place, with the reason", async () => {
		const l = libvirtd();
		l.add("web", { live: { active: BASE, chain: ["cloud.qcow2"] } });
		expect(await l.backup.backupSnapshotSupport("web", ["vda"])).toEqual({
			ok: false,
			reason: "The disk vda of web sits on a base image",
		});
	});
});

import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { spawnStream } from "../exec.js";
import type { HostExec, SpawnStream } from "../ports.js";
import { createDomains } from "./domains.js";
import { createStorage, parseVolumeNames, parseVolumeXml } from "./storage.js";
import { createVirsh } from "./virsh.js";

const fixture = (name: string) =>
	readFileSync(
		new URL(`../../test/fixtures/libvirt/${name}`, import.meta.url),
		"utf8",
	);

type Reply = { code?: number; stdout?: string; stderr?: string };

function scripted(table: Record<string, Reply | ((input?: string) => Reply)>) {
	const calls: { args: string[]; input?: string }[] = [];
	const exec: HostExec = async (_file, args, opts) => {
		const command = args.slice(2);
		calls.push({ args: command, input: opts?.input });
		const hit = table[command.join(" ")];
		if (hit === undefined)
			return {
				code: 1,
				stdout: "",
				stderr: `error: unscripted: ${command.join(" ")}`,
			};
		const reply = typeof hit === "function" ? hit(opts?.input) : hit;
		return {
			code: reply.code ?? 0,
			stdout: reply.stdout ?? "",
			stderr: reply.stderr ?? "",
		};
	};
	const virsh = createVirsh(exec);
	return { storage: createStorage(virsh, createDomains(virsh)), calls, exec };
}

const MIB = 2 ** 20;
const names = (calls: { args: string[] }[]) =>
	calls.map((c) => c.args.join(" "));
/** What `vol-dumpxml` says of a volume: the format libvirt takes it for (by its content) and the size of the file. */
const volXml = (name: string, format: string, physical = 16 * MIB): Reply => ({
	stdout: `<volume type='file'><name>${name}</name><capacity unit='bytes'>${physical}</capacity><allocation unit='bytes'>4096</allocation><physical unit='bytes'>${physical}</physical><target><path>/var/lib/libvirt/images/neo-vms/${name}</path><format type='${format}'/></target></volume>`,
});

describe("parsers", () => {
	test("vol-list rows become volume names, odd names are skipped", () => {
		expect(parseVolumeNames(fixture("vol-list.txt"))).toEqual([
			"fx-linux-disk0.qcow2",
			"fx-win11-disk0.qcow2",
			"fx-win11-disk1.qcow2",
		]);
		expect(
			parseVolumeNames(
				" Name   Path\n-----\n -x.iso   /p/-x.iso\n a.iso   /p/a.iso\n a..b.iso   /p/a..b.iso\n",
			),
		).toEqual(["a.iso"]);
	});

	test("vol-dumpxml gives format, sizes, path and mtime", () => {
		expect(parseVolumeXml(fixture("vol-dumpxml.xml"))).toEqual({
			name: "fx-linux-disk0.qcow2",
			path: "/var/lib/libvirt/images/neo-vms/fx-linux-disk0.qcow2",
			format: "qcow2",
			capacityBytes: 67108864,
			allocationBytes: 200704,
			mtime: 1793326434799,
		});
	});

	test("an unreadable volume is INTERNAL", () => {
		expect(() => parseVolumeXml("<volume/>")).toThrowError(
			expect.objectContaining({ code: "INTERNAL" }),
		);
	});
});

describe("pools", () => {
	test("reads the state and the sizes of the neod pools", async () => {
		const { storage, calls } = scripted({
			"pool-list --all": { stdout: fixture("pool-list.txt") },
			"pool-info --pool neo-iso --bytes": {
				stdout: fixture("pool-info.txt").replace("neo-vms", "neo-iso"),
			},
			"pool-info --pool neo-vms --bytes": { stdout: fixture("pool-info.txt") },
		});
		const pools = await storage.pools();
		expect(pools).toEqual([
			{
				name: "neo-iso",
				path: "/var/lib/libvirt/images/neo-iso",
				active: true,
				capacityBytes: 67317051392,
				allocationBytes: 64483737600,
				availableBytes: 2833313792,
			},
			{
				name: "neo-vms",
				path: "/var/lib/libvirt/images/neo-vms",
				active: true,
				capacityBytes: 67317051392,
				allocationBytes: 64483737600,
				availableBytes: 2833313792,
			},
		]);
		expect(names(calls)).toContain("pool-info --pool neo-vms --bytes");
	});

	test("pools with refresh runs pool-refresh before pool-info, without it does not", async () => {
		const table = {
			"pool-list --all": { stdout: " neo-vms   active   yes\n" },
			"pool-refresh --pool neo-vms": { stdout: "" },
			"pool-info --pool neo-vms --bytes": { stdout: fixture("pool-info.txt") },
		};
		const plain = scripted(table);
		await plain.storage.pools();
		expect(names(plain.calls)).not.toContain("pool-refresh --pool neo-vms");
		const fresh = scripted(table);
		await fresh.storage.pools({ refresh: true });
		const order = names(fresh.calls);
		expect(order.indexOf("pool-refresh --pool neo-vms")).toBeGreaterThan(-1);
		expect(order.indexOf("pool-refresh --pool neo-vms")).toBeLessThan(
			order.indexOf("pool-info --pool neo-vms --bytes"),
		);
	});

	test("pools with refresh leaves the NAS pool alone (a hung mount must not stall every check)", async () => {
		const { storage, calls } = scripted({
			"pool-list --all": {
				stdout: " neo-vms   active   yes\n neo-nas   active   yes\n",
			},
			"pool-refresh --pool neo-vms": { stdout: "" },
			"pool-info --pool neo-vms --bytes": { stdout: fixture("pool-info.txt") },
			"pool-info --pool neo-nas --bytes": { stdout: fixture("pool-info.txt") },
			"pool-dumpxml --pool neo-nas": {
				stdout: "<pool><target><path>/srv/nas</path></target></pool>",
			},
		});
		await storage.pools({ refresh: true });
		expect(names(calls)).toContain("pool-refresh --pool neo-vms");
		expect(names(calls)).not.toContain("pool-refresh --pool neo-nas");
	});

	test("an inactive pool is reported inactive", async () => {
		const { storage } = scripted({
			"pool-list --all": { stdout: " neo-vms   inactive   yes\n" },
			"pool-info --pool neo-vms --bytes": {
				stdout:
					"State:          inactive\nCapacity:       0\nAllocation:     0\nAvailable:      0\n",
			},
		});
		expect((await storage.pools())[0]?.active).toBe(false);
	});
});

describe("setNasPools", () => {
	const pools = (rows: string) => ({
		"pool-list --all": { stdout: rows },
	});
	const dump = (path: string) => ({
		stdout: `<pool><target><path>${path}</path></target></pool>`,
	});
	const sub = "neo-nas-0a1b2c3d";

	test("defines a directory pool per folder, sets autostart and starts it", async () => {
		const { storage, calls } = scripted({
			...pools(" neo-vms   active   yes\n"),
			"pool-define-as --name neo-nas --type dir --target /mnt/neo/nas/isos": {},
			"pool-autostart --pool neo-nas": {},
			"pool-start --pool neo-nas": {},
			[`pool-define-as --name ${sub} --type dir --target /mnt/neo/nas/isos/linux`]:
				{},
			[`pool-autostart --pool ${sub}`]: {},
			[`pool-start --pool ${sub}`]: {},
		});
		await storage.setNasPools([
			{ pool: "neo-nas", path: "/mnt/neo/nas/isos" },
			{ pool: sub as never, path: "/mnt/neo/nas/isos/linux" },
		]);
		expect(names(calls)).toEqual([
			"pool-list --all",
			"pool-define-as --name neo-nas --type dir --target /mnt/neo/nas/isos",
			"pool-autostart --pool neo-nas",
			"pool-start --pool neo-nas",
			`pool-define-as --name ${sub} --type dir --target /mnt/neo/nas/isos/linux`,
			`pool-autostart --pool ${sub}`,
			`pool-start --pool ${sub}`,
		]);
	});

	test("a pool that is wanted unchanged is left alone", async () => {
		const { storage, calls } = scripted({
			...pools(" neo-vms   active   yes\n neo-nas   active   yes\n"),
			"pool-dumpxml --pool neo-nas": dump("/mnt/neo/nas/isos"),
		});
		await storage.setNasPools([{ pool: "neo-nas", path: "/mnt/neo/nas/isos" }]);
		expect(names(calls)).toEqual([
			"pool-list --all",
			"pool-dumpxml --pool neo-nas",
		]);
	});

	test("a changed path destroys and undefines the old pool first; the files are never touched", async () => {
		const { storage, calls } = scripted({
			...pools(" neo-vms   active   yes\n neo-nas   active   yes\n"),
			"pool-dumpxml --pool neo-nas": dump("/mnt/neo/nas/old"),
			"pool-destroy --pool neo-nas": {},
			"pool-undefine --pool neo-nas": {},
			"pool-define-as --name neo-nas --type dir --target /mnt/other": {},
			"pool-autostart --pool neo-nas": {},
			"pool-start --pool neo-nas": {},
		});
		await storage.setNasPools([{ pool: "neo-nas", path: "/mnt/other" }]);
		const order = names(calls);
		expect(order.indexOf("pool-destroy --pool neo-nas")).toBeLessThan(
			order.indexOf("pool-undefine --pool neo-nas"),
		);
		expect(order.indexOf("pool-undefine --pool neo-nas")).toBeLessThan(
			order.indexOf(
				"pool-define-as --name neo-nas --type dir --target /mnt/other",
			),
		);
		// no build, no delete of anything
		expect(order.some((c) => /build|delete|vol-/.test(c))).toBe(false);
	});

	test("pools that are no longer wanted are removed, an inactive one is only undefined; neo-vms is never touched", async () => {
		const { storage, calls } = scripted({
			...pools(
				` neo-vms   active   yes\n neo-nas   inactive   yes\n ${sub}   active   yes\n`,
			),
			"pool-undefine --pool neo-nas": {},
			[`pool-destroy --pool ${sub}`]: {},
			[`pool-undefine --pool ${sub}`]: {},
		});
		await storage.setNasPools([]);
		expect(names(calls)).toEqual([
			"pool-list --all",
			"pool-undefine --pool neo-nas",
			`pool-destroy --pool ${sub}`,
			`pool-undefine --pool ${sub}`,
		]);
	});

	test("an empty list without NAS pools does nothing", async () => {
		const { storage, calls } = scripted(pools(" neo-vms   active   yes\n"));
		await storage.setNasPools([]);
		expect(names(calls)).toEqual(["pool-list --all"]);
	});

	test("a pool that cannot start is undefined again", async () => {
		const { storage, calls } = scripted({
			...pools(""),
			"pool-define-as --name neo-nas --type dir --target /srv/nas": {},
			"pool-autostart --pool neo-nas": {},
			"pool-start --pool neo-nas": {
				code: 1,
				stderr:
					"error: Failed to start pool neo-nas\nerror: cannot open directory\n",
			},
			"pool-undefine --pool neo-nas": {},
		});
		await expect(
			storage.setNasPools([{ pool: "neo-nas", path: "/srv/nas" }]),
		).rejects.toThrow();
		expect(names(calls).at(-1)).toBe("pool-undefine --pool neo-nas");
	});

	test.each([
		"relative/path",
		"/srv/../etc",
		"/srv/nas/",
		"/srv//nas",
		"-rf",
		"/srv/na\ns",
		"/srv/<x>",
		"",
	])("the path %j is INVALID before virsh is called", async (path) => {
		const { storage, calls } = scripted({});
		await expect(
			storage.setNasPools([{ pool: "neo-nas", path }]),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	test.each(["neo-vms", "neo-iso", "neo-nas-xyz", "neo-nas-0A1B2C3D"])(
		"the pool name %j is not a NAS pool and is refused before virsh is called",
		async (pool) => {
			const { storage, calls } = scripted({});
			await expect(
				storage.setNasPools([{ pool: pool as never, path: "/mnt/neo/nas" }]),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(calls).toHaveLength(0);
		},
	);

	test("a pool listed twice is refused", async () => {
		const { storage, calls } = scripted({});
		await expect(
			storage.setNasPools([
				{ pool: "neo-nas", path: "/mnt/neo/a" },
				{ pool: "neo-nas", path: "/mnt/neo/b" },
			]),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toHaveLength(0);
	});

	test("volumes of a NAS pool are not re-read unless asked; other pools always are", async () => {
		const { storage, calls } = scripted({
			"vol-list --pool neo-nas": { stdout: " Name  Path\n------\n" },
			"pool-refresh --pool neo-nas": {},
			"pool-refresh --pool neo-iso": {},
			"vol-list --pool neo-iso": { stdout: " Name  Path\n------\n" },
		});
		await storage.volumes("neo-nas");
		expect(names(calls)).not.toContain("pool-refresh --pool neo-nas");
		await storage.volumes("neo-nas", { refresh: true });
		expect(names(calls)).toContain("pool-refresh --pool neo-nas");
		await storage.volumes("neo-iso");
		expect(names(calls)).toContain("pool-refresh --pool neo-iso");
	});
});

describe("volume commands", () => {
	test("volumes refreshes the pool, lists it and dumps every volume", async () => {
		const { storage, calls } = scripted({
			"pool-refresh --pool neo-vms": {},
			"vol-list --pool neo-vms": { stdout: fixture("vol-list.txt") },
			"vol-dumpxml --pool neo-vms --vol fx-linux-disk0.qcow2": {
				stdout: fixture("vol-dumpxml.xml"),
			},
			"vol-dumpxml --pool neo-vms --vol fx-win11-disk0.qcow2": {
				code: 1,
				stderr:
					"error: failed to get vol 'x'\nerror: Storage volume not found\n",
			},
			"vol-dumpxml --pool neo-vms --vol fx-win11-disk1.qcow2": {
				stdout: fixture("vol-dumpxml.xml"),
			},
		});
		const volumes = await storage.volumes("neo-vms");
		expect(volumes).toHaveLength(2);
		expect(names(calls)[0]).toBe("pool-refresh --pool neo-vms");
	});

	test("createVolume: exact argv, qcow2 is thin (no --prealloc-metadata: with libvirt 11 it allocates the whole capacity), raw does not", async () => {
		const { storage, calls } = scripted({
			"vol-create-as --pool neo-vms --name a.qcow2 --capacity 16777216b --format qcow2":
				{},
			"vol-create-as --pool neo-iso --name a.iso --capacity 1048576b --format raw":
				{},
		});
		await storage.createVolume("neo-vms", "a.qcow2", 16 * MIB, "qcow2");
		await storage.createVolume("neo-iso", "a.iso", MIB, "raw");
		expect(calls).toHaveLength(2);
	});

	test("createVolume with sparse: a raw volume is made with no allocation, a qcow2 one is not changed", async () => {
		const { storage, calls } = scripted({
			"vol-create-as --pool neo-vms --name s.img --capacity 1048576b --format raw --allocation 0b":
				{},
			"vol-create-as --pool neo-vms --name s.qcow2 --capacity 1048576b --format qcow2":
				{},
		});
		await storage.createVolume("neo-vms", "s.img", MIB, "raw", {
			sparse: true,
		});
		await storage.createVolume("neo-vms", "s.qcow2", MIB, "qcow2", {
			sparse: true,
		});
		expect(calls).toHaveLength(2);
	});

	test("createVolume of an existing volume is CONFLICT", async () => {
		const { storage } = scripted({
			"vol-create-as --pool neo-vms --name a.qcow2 --capacity 16777216b --format qcow2":
				{
					code: 1,
					stderr:
						"error: Failed to create vol a.qcow2\nerror: storage volume 'a.qcow2' exists already\n",
				},
		});
		await expect(
			storage.createVolume("neo-vms", "a.qcow2", 16 * MIB, "qcow2"),
		).rejects.toMatchObject({
			code: "CONFLICT",
		});
	});

	test("deleteVolume, cloneVolume, uploadVolume and downloadVolume: exact argv", async () => {
		const { storage, calls } = scripted({
			"vol-delete --pool neo-vms --vol a.qcow2": {},
			"vol-dumpxml --pool neo-vms --vol a.qcow2": volXml("a.qcow2", "qcow2"),
			"vol-clone --pool neo-vms --vol a.qcow2 --newname b.qcow2": {},
			"vol-upload --pool neo-iso --vol a.iso --file /var/lib/neo/uploads/x.part --sparse":
				{},
			"vol-download --pool neo-iso --vol a.iso --file /var/lib/neo/exports/a.iso --sparse":
				{},
		});
		await storage.deleteVolume("neo-vms", "a.qcow2");
		await storage.cloneVolume("neo-vms", "a.qcow2", "b.qcow2", "qcow2");
		await storage.uploadVolume(
			"neo-iso",
			"a.iso",
			"/var/lib/neo/uploads/x.part",
		);
		await storage.downloadVolume(
			"neo-iso",
			"a.iso",
			"/var/lib/neo/exports/a.iso",
		);
		expect(names(calls)).toEqual([
			"vol-delete --pool neo-vms --vol a.qcow2",
			// libvirt is asked what it takes the volume for right before its own copy, which goes by that look
			"vol-dumpxml --pool neo-vms --vol a.qcow2",
			"vol-clone --pool neo-vms --vol a.qcow2 --newname b.qcow2",
			"vol-upload --pool neo-iso --vol a.iso --file /var/lib/neo/uploads/x.part --sparse",
			"vol-download --pool neo-iso --vol a.iso --file /var/lib/neo/exports/a.iso --sparse",
		]);
	});

	test("convertVolume sends the XML on stdin", async () => {
		const { storage, calls } = scripted({
			"vol-dumpxml --pool neo-iso --vol a.img": volXml("a.img", "raw"),
			"vol-create-from --pool neo-vms --file /dev/stdin --inputpool neo-iso --vol a.img":
				{},
		});
		await storage.convertVolume(
			{ pool: "neo-iso", volume: "a.img", format: "raw" },
			{ pool: "neo-vms", volume: "m-disk0.qcow2", format: "qcow2" },
		);
		expect(calls[1]?.input).toBe(
			"<volume><name>m-disk0.qcow2</name><target><format type='qcow2'/></target></volume>",
		);
	});

	test("resizeVolume grows with an absolute size", async () => {
		const { storage, calls } = scripted({
			"vol-dumpxml --pool neo-vms --vol a.qcow2": volXml("a.qcow2", "qcow2"),
			"vol-info --pool neo-vms --vol a.qcow2 --bytes": {
				stdout: `Capacity:       ${16 * MIB} bytes\nAllocation:     4096 bytes\n`,
			},
			"vol-resize --pool neo-vms --vol a.qcow2 --capacity 33554432b": {},
		});
		await storage.resizeVolume("neo-vms", "a.qcow2", 32 * MIB, "qcow2");
		expect(names(calls)).toEqual([
			"vol-dumpxml --pool neo-vms --vol a.qcow2",
			"vol-info --pool neo-vms --vol a.qcow2 --bytes",
			"vol-resize --pool neo-vms --vol a.qcow2 --capacity 33554432b",
		]);
		expect(names(calls).join(" ")).not.toMatch(/--shrink|--delta/);
	});

	test.each([16 * MIB, 8 * MIB])(
		"resizeVolume to %d bytes is INVALID and never resizes",
		async (size) => {
			const { storage, calls } = scripted({
				"vol-dumpxml --pool neo-vms --vol a.qcow2": volXml("a.qcow2", "qcow2"),
				"vol-info --pool neo-vms --vol a.qcow2 --bytes": {
					stdout: `Capacity:       ${16 * MIB} bytes\nAllocation:     4096 bytes\n`,
				},
			});
			await expect(
				storage.resizeVolume("neo-vms", "a.qcow2", size, "qcow2"),
			).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(names(calls).some((c) => c.startsWith("vol-resize"))).toBe(false);
		},
	);

	test.each([
		"-x.qcow2",
		"../x.qcow2",
		"a b.qcow2",
		"a\nb.qcow2",
		"a'b.qcow2",
		"$(x).qcow2",
		"x".repeat(201),
	])(
		"hostile volume name %j is INVALID before anything runs",
		async (hostile) => {
			const { storage, calls } = scripted({});
			const attempts = [
				storage.createVolume("neo-vms", hostile, MIB, "qcow2"),
				storage.deleteVolume("neo-vms", hostile),
				storage.resizeVolume("neo-vms", hostile, MIB, "qcow2"),
				storage.cloneVolume("neo-vms", hostile, "ok.qcow2", "qcow2"),
				storage.cloneVolume("neo-vms", "ok.qcow2", hostile, "qcow2"),
				storage.convertVolume(
					{ pool: "neo-vms", volume: hostile, format: "raw" },
					{ pool: "neo-vms", volume: "ok.qcow2", format: "raw" },
				),
				storage.convertVolume(
					{ pool: "neo-vms", volume: "ok.qcow2", format: "raw" },
					{ pool: "neo-vms", volume: hostile, format: "raw" },
				),
				storage.uploadVolume("neo-vms", hostile, "/tmp/x"),
				storage.downloadVolume("neo-vms", hostile, "/tmp/x"),
			];
			for (const attempt of attempts)
				await expect(attempt).rejects.toMatchObject({ code: "INVALID" });
			expect(calls).toHaveLength(0);
		},
	);

	test.each([
		"-x",
		"relative/path",
		"../etc/shadow",
		"/tmp/../etc/shadow",
		"/tmp//x",
		"/tmp/./x",
		"/tmp/x/",
		"/",
		"/tmp/a\nb",
		`/${"x".repeat(5000)}`,
	])("host file %j is INVALID before anything runs", async (file) => {
		const { storage, calls } = scripted({});
		await expect(
			storage.uploadVolume("neo-vms", "ok.qcow2", file),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			storage.downloadVolume("neo-vms", "ok.qcow2", file),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toHaveLength(0);
	});

	test("an unknown pool, a zero size and an unknown format are INVALID", async () => {
		const { storage, calls } = scripted({});
		await expect(storage.volumes("neo-x" as never)).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			storage.createVolume("neo-vms", "a.qcow2", 0, "qcow2"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			storage.createVolume("neo-vms", "a.qcow2", 1.5, "qcow2"),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		await expect(
			storage.createVolume("neo-vms", "a.qcow2", MIB, "vmdk" as never),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toHaveLength(0);
	});
});

describe("deleteMachine", () => {
	const UUID = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a61";
	const OTHER = "6b1f0c2e-3d5a-4f6b-9a0e-1c2d3e4f5a99";
	const xmlOf = (
		name: string,
		uuid: string,
		disk: string,
		cd?: string,
	) => `<domain type='qemu'><name>${name}</name><uuid>${uuid}</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<disk type='volume' device='disk'><driver name='qemu' type='qcow2'/><source pool='neo-vms' volume='${disk}'/><target dev='vda' bus='virtio'/></disk>
${cd ? `<disk type='volume' device='cdrom'><driver name='qemu' type='raw'/><source pool='neo-iso' volume='${cd}'/><target dev='sda' bus='sata'/><readonly/></disk>` : ""}
</devices></domain>`;
	const listOf = (rows: [string, string][]) =>
		rows.map(([u, n]) => `${u} ${n}\n`).join("");
	const volList = (pool: string, vols: string[]) =>
		` Name   Path\n-----\n${vols.map((v) => ` ${v}   /var/lib/libvirt/images/${pool}/${v}\n`).join("")}`;

	function scenario(opts: { state?: string; sharedPrimary?: boolean } = {}) {
		const deleted: string[] = [];
		const table: Record<string, Reply> = {
			"domstate --domain dev-01 --reason": {
				stdout: `${opts.state ?? "shut off (unknown)"}\n`,
			},
			"dumpxml --domain dev-01 --inactive": {
				stdout: xmlOf("dev-01", UUID, "dev-01-disk0.qcow2", "debian.iso"),
			},
			"destroy --domain dev-01": {},
			"dumpxml --domain dev-01": {
				stdout: xmlOf("dev-01", UUID, "dev-01-disk0.qcow2", "debian.iso"),
			},
			"undefine --domain dev-01 --nvram --tpm --snapshots-metadata --checkpoints-metadata --managed-save":
				{},
			// The remaining domain keeps using one overlay of dev-01's chain.
			"list --all --uuid --name": { stdout: listOf([[OTHER, "other"]]) },
			[`dumpxml --domain ${OTHER} --inactive`]: {
				stdout: xmlOf("other", OTHER, "other-disk0.qcow2"),
			},
			[`dumpxml --domain ${OTHER}`]: {
				stdout: xmlOf(
					"other",
					OTHER,
					opts.sharedPrimary ? "dev-01-disk0.qcow2" : "dev-01-disk0.1793313999",
				),
			},
			"pool-refresh --pool neo-vms": {},
			"pool-refresh --pool neo-iso": {},
			"vol-list --pool neo-vms": {
				stdout: volList("neo-vms", [
					"dev-01-disk0.qcow2",
					"dev-01-disk0.1793313026",
					"dev-01-disk0.1793313999",
					"dev-01-disk0.before-docker.qcow2",
					"dev-01-disk0-extra.qcow2",
					"dev-011-disk0.1793313026",
					"other-disk0.qcow2",
				]),
			},
			"vol-list --pool neo-iso": {
				stdout: volList("neo-iso", [
					"debian.iso",
					"debian.1793313028",
					"debian.1793313029",
					"other.1793313028",
				]),
			},
		};
		for (const v of [
			"dev-01-disk0.qcow2",
			"dev-01-disk0.1793313026",
			"dev-01-disk0.before-docker.qcow2",
		])
			table[`vol-delete --pool neo-vms --vol ${v}`] = {};
		if (opts.sharedPrimary)
			table["vol-delete --pool neo-vms --vol dev-01-disk0.1793313999"] = {};
		for (const v of ["debian.1793313028", "debian.1793313029"])
			table[`vol-delete --pool neo-iso --vol ${v}`] = {};
		const s = scripted(table);
		return { ...s, deleted };
	}

	test("with deleteDisks it removes the disk, revert overlays and CD overlays nobody uses, and keeps the ones another domain uses", async () => {
		const { storage, calls } = scenario();
		await storage.deleteMachine("dev-01", { deleteDisks: true });
		const deleted = names(calls).filter((c) => c.startsWith("vol-delete"));
		expect(deleted.sort()).toEqual(
			[
				"vol-delete --pool neo-vms --vol dev-01-disk0.qcow2",
				"vol-delete --pool neo-vms --vol dev-01-disk0.1793313026",
				"vol-delete --pool neo-vms --vol dev-01-disk0.before-docker.qcow2",
				"vol-delete --pool neo-iso --vol debian.1793313028",
				"vol-delete --pool neo-iso --vol debian.1793313029",
			].sort(),
		);
		// The in-use overlay, the shared base name, a longer machine name and the library image stay.
		expect(deleted.join(" ")).not.toContain("1793313999");
		expect(deleted.join(" ")).not.toContain("dev-011");
		expect(deleted.join(" ")).not.toContain("extra");
		expect(deleted.join(" ")).not.toContain("--vol debian.iso");
		expect(deleted.join(" ")).not.toContain("other.");
	});

	test.each(["running (booted)", "paused (user)", "crashed (panicked)"])(
		"with onlyOff a machine that is %s is refused: nothing is forced off, undefined or deleted",
		async (state) => {
			const { storage, calls } = scripted({
				"domstate --domain dev-01 --reason": { stdout: `${state}\n` },
			});
			await expect(
				storage.deleteMachine("dev-01", { deleteDisks: true, onlyOff: true }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(names(calls)).toEqual(["domstate --domain dev-01 --reason"]);
		},
	);

	test("a machine with external snapshots: the overlay it runs on, the image under it and the memory files go (L9)", async () => {
		const overlay = "dev-01-disk0.s1.qcow2";
		const table: Record<string, Reply> = {
			"domstate --domain dev-01 --reason": { stdout: "shut off (unknown)\n" },
			"dumpxml --domain dev-01 --inactive": {
				stdout: xmlOf("dev-01", UUID, overlay),
			},
			"undefine --domain dev-01 --nvram --tpm --snapshots-metadata --checkpoints-metadata --managed-save":
				{},
			"list --all --uuid --name": { stdout: listOf([[OTHER, "other"]]) },
			[`dumpxml --domain ${OTHER} --inactive`]: {
				stdout: xmlOf("other", OTHER, "other-disk0.raw"),
			},
			[`dumpxml --domain ${OTHER}`]: {
				stdout: xmlOf("other", OTHER, "other-disk0.raw"),
			},
			[`vol-dumpxml --pool neo-vms --vol ${overlay}`]: {
				stdout:
					"<volume><name>x</name><backingStore><path>/var/lib/libvirt/images/neo-vms/dev-01-disk0.raw</path><format type='raw'/></backingStore></volume>",
			},
			"vol-dumpxml --pool neo-vms --vol dev-01-disk0.raw": {
				stdout: "<volume><name>x</name></volume>",
			},
			"pool-refresh --pool neo-vms": {},
			"vol-list --pool neo-vms": {
				stdout: volList("neo-vms", [
					overlay,
					"dev-01-disk0.raw",
					"dev-01.s1.mem",
					"dev-01.live.mem",
					"dev-011.s1.mem",
					"other-disk0.raw",
				]),
			},
		};
		for (const v of [
			overlay,
			"dev-01-disk0.raw",
			"dev-01.s1.mem",
			"dev-01.live.mem",
		])
			table[`vol-delete --pool neo-vms --vol ${v}`] = {};
		const { storage, calls } = scripted(table);
		await storage.deleteMachine("dev-01", { deleteDisks: true });
		const deleted = names(calls).filter((c) => c.startsWith("vol-delete"));
		expect(deleted.sort()).toEqual(
			[overlay, "dev-01-disk0.raw", "dev-01.s1.mem", "dev-01.live.mem"]
				.map((v) => `vol-delete --pool neo-vms --vol ${v}`)
				.sort(),
		);
	});

	test("a primary disk that another domain also uses is kept (M-1)", async () => {
		const { storage, calls } = scenario({ sharedPrimary: true });
		await storage.deleteMachine("dev-01", { deleteDisks: true });
		const deleted = names(calls).filter((c) => c.startsWith("vol-delete"));
		expect(deleted.join(" ")).not.toContain("--vol dev-01-disk0.qcow2");
		// what nobody else uses still goes
		expect(deleted).toContain(
			"vol-delete --pool neo-vms --vol dev-01-disk0.1793313026",
		);
	});

	test("disks are collected from VM_DISK_POOLS only: a volume in a NAS pool is never deleted with the machine", async () => {
		const nasXml = `<domain type='qemu'><name>dev-01</name><uuid>${UUID}</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<disk type='volume' device='disk'><driver name='qemu' type='qcow2'/><source pool='neo-nas-0a1b2c3d' volume='nas-disk.qcow2'/><target dev='vda' bus='virtio'/></disk>
<disk type='volume' device='disk'><driver name='qemu' type='qcow2'/><source pool='neo-nas' volume='nas-disk2.qcow2'/><target dev='vdb' bus='virtio'/></disk>
<disk type='volume' device='cdrom'><driver name='qemu' type='raw'/><source pool='neo-nas' volume='debian.iso'/><target dev='sda' bus='sata'/><readonly/></disk>
</devices></domain>`;
		const { storage, calls } = scripted({
			"domstate --domain dev-01 --reason": { stdout: "shut off (unknown)\n" },
			"dumpxml --domain dev-01 --inactive": { stdout: nasXml },
			"undefine --domain dev-01 --nvram --tpm --snapshots-metadata --checkpoints-metadata --managed-save":
				{},
			"list --all --uuid --name": { stdout: "" },
			"pool-refresh --pool neo-vms": {},
			"vol-list --pool neo-vms": { stdout: volList("neo-vms", []) },
			"pool-refresh --pool neo-iso": {},
			"vol-list --pool neo-iso": { stdout: volList("neo-iso", []) },
		});
		await storage.deleteMachine("dev-01", { deleteDisks: true });
		expect(names(calls).some((c) => c.startsWith("vol-delete"))).toBe(false);
		expect(names(calls).some((c) => /neo-nas/.test(c))).toBe(false);
	});

	test("without deleteDisks no volume is removed", async () => {
		const { storage, calls } = scenario();
		await storage.deleteMachine("dev-01", { deleteDisks: false });
		expect(names(calls).some((c) => c.startsWith("vol-delete"))).toBe(false);
		expect(names(calls).some((c) => c.startsWith("vol-list"))).toBe(false);
	});

	test.each(["shut off (unknown)", "running (booted)"])(
		"a machine on the layer of a backup (%s) is not removed with its disks kept: they would end at the backup",
		async (state) => {
			const onLayer = xmlOf(
				"dev-01",
				UUID,
				"dev-01-disk0.neo-bk-abc123def456.qcow2",
			);
			const { storage, calls } = scripted({
				"domstate --domain dev-01 --reason": { stdout: `${state}\n` },
				"dumpxml --domain dev-01 --inactive": { stdout: onLayer },
				"dumpxml --domain dev-01": { stdout: onLayer },
			});
			await expect(
				storage.deleteMachine("dev-01", { deleteDisks: false }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			expect(
				names(calls).some((c) => /^(undefine|destroy|vol-delete)/.test(c)),
			).toBe(false);
		},
	);

	test("undefine carries the L5 flags, after the inactive XML was read", async () => {
		const { storage, calls } = scenario();
		await storage.deleteMachine("dev-01", { deleteDisks: false });
		const undefine = names(calls).find((c) => c.startsWith("undefine"));
		expect(undefine).toBe(
			"undefine --domain dev-01 --nvram --tpm --snapshots-metadata --checkpoints-metadata --managed-save",
		);
		expect(
			names(calls).indexOf("dumpxml --domain dev-01 --inactive"),
		).toBeLessThan(names(calls).indexOf(undefine as string));
		expect(names(calls).some((c) => c.startsWith("destroy"))).toBe(false);
	});

	test("a running machine is destroyed first", async () => {
		const { storage, calls } = scenario({ state: "running (booted)" });
		await storage.deleteMachine("dev-01", { deleteDisks: false });
		const order = names(calls);
		expect(order.indexOf("destroy --domain dev-01")).toBeGreaterThan(-1);
		expect(order.indexOf("destroy --domain dev-01")).toBeLessThan(
			order.findIndex((c) => c.startsWith("undefine")),
		);
	});

	test("an unknown machine is NOT_FOUND and nothing is undefined", async () => {
		const { storage, calls } = scripted({
			"domstate --domain nope --reason": {
				code: 1,
				stderr: "error: failed to get domain 'nope'\n",
			},
		});
		await expect(
			storage.deleteMachine("nope", { deleteDisks: true }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(names(calls).some((c) => c.startsWith("undefine"))).toBe(false);
	});

	test("a hostile name is INVALID before anything runs", async () => {
		const { storage, calls } = scripted({});
		await expect(
			storage.deleteMachine("-rf", { deleteDisks: true }),
		).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(calls).toHaveLength(0);
	});
});

describe("readVolume and writeVolume", () => {
	const dump = (physical: string, format = "qcow2") =>
		`<volume><name>a.img</name><capacity unit='bytes'>1048576</capacity><physical unit='bytes'>${physical}</physical><target><path>/p/a.img</path><format type='${format}'/></target></volume>`;
	function fakeSpawn(run: { out?: string; code?: number; err?: string }) {
		const calls: { file: string; args: string[] }[] = [];
		const received: Buffer[] = [];
		const spawn: SpawnStream = (file, args, opts) => {
			calls.push({ file, args });
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const stdin = new PassThrough();
			stdin.on("data", (chunk: Buffer) => received.push(chunk));
			let onExit: (code: number | null) => void = () => {};
			const done = (): void => {
				stdout.end(run.out ?? "");
				stderr.end(run.err ?? "");
				setImmediate(() => onExit(run.code ?? 0));
			};
			if (opts?.stdin) stdin.once("finish", done);
			else setImmediate(done);
			return {
				stdout,
				stderr,
				...(opts?.stdin ? { stdin } : {}),
				kill() {},
				onExit(cb) {
					onExit = cb;
				},
			};
		};
		return { spawn, calls, received };
	}
	const make = (
		table: Record<string, Reply>,
		spawn: SpawnStream,
	): ReturnType<typeof createStorage> => {
		const { exec } = scripted(table);
		const virsh = createVirsh(exec);
		return createStorage(virsh, createDomains(virsh), spawn);
	};
	const collect = async (stream: Readable): Promise<Buffer> => {
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(chunk as Buffer);
		return Buffer.concat(chunks);
	};

	test("a volume is read through a pipe, as many bytes as the file has", async () => {
		const { spawn, calls } = fakeSpawn({ out: "hello" });
		const storage = make(
			{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("5") } },
			spawn,
		);
		const read = await storage.readVolume("neo-vms", "a.img");
		expect(read.bytes).toBe(5);
		expect((await collect(read.stream)).toString()).toBe("hello");
		expect(calls[0]?.args.join(" ")).toContain(
			"vol-download --pool neo-vms --vol a.img --file /dev/fd/3",
		);
	});

	test("another number of bytes than the file has fails the stream", async () => {
		const { spawn } = fakeSpawn({ out: "hel" });
		const storage = make(
			{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("5") } },
			spawn,
		);
		const read = await storage.readVolume("neo-vms", "a.img");
		await expect(collect(read.stream)).rejects.toMatchObject({
			code: "INTERNAL",
		});
	});

	// a reader slower than virsh: the process has ended while the rest of the data still waits in the pipe
	test("data that comes after the exit of virsh is read and counted", async () => {
		const stdout = new PassThrough();
		const spawn: SpawnStream = () => {
			let onExit: (code: number | null) => void = () => {};
			setImmediate(() => {
				stdout.write("hel");
				onExit(0);
				setTimeout(() => stdout.end("lo"), 20);
			});
			return {
				stdout,
				stderr: new PassThrough().end(),
				kill() {},
				onExit(cb) {
					onExit = cb;
				},
			};
		};
		const storage = make(
			{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("5") } },
			spawn,
		);
		const read = await storage.readVolume("neo-vms", "a.img");
		expect((await collect(read.stream)).toString()).toBe("hello");
	});

	test("a failed virsh fails the stream with its words", async () => {
		const { spawn } = fakeSpawn({
			out: "",
			code: 1,
			err: "error: Storage volume not found: no storage vol with matching name 'a.img'",
		});
		const storage = make(
			{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("5") } },
			spawn,
		);
		const read = await storage.readVolume("neo-vms", "a.img");
		await expect(collect(read.stream)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		await expect(
			make(
				{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("0") } },
				spawn,
			).readVolume("neo-vms", "a.img"),
		).rejects.toMatchObject({ code: "UNAVAILABLE" });
	});

	test("an empty qcow2 file reads as nothing, not as an error (m-K)", async () => {
		const { spawn } = fakeSpawn({ out: "" });
		// what libvirt 11 prints for an empty file: no physical, capacity and allocation 0 (seen on the dev target)
		const empty =
			"<volume type='file'><name>a.img</name><capacity unit='bytes'>0</capacity><allocation unit='bytes'>0</allocation><target><path>/p/a.img</path><format type='qcow2'/></target></volume>";
		const read = await make(
			{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: empty } },
			spawn,
		).readVolume("neo-vms", "a.img");
		expect(read.bytes).toBe(0);
		expect((await collect(read.stream)).length).toBe(0);
	});

	test("a cancel while virsh sends nothing leaves no process behind", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-read-volume-"));
		const stand = join(dir, "virsh");
		const pidFile = join(dir, "pid");
		// a virsh that hangs on its storage: nothing is written, so no broken pipe ends it
		writeFileSync(
			stand,
			`#!/bin/sh\necho "$$" > '${pidFile}'\nexec sleep 60\n`,
			{
				mode: 0o755,
			},
		);
		const storage = make(
			{ "vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("1024") } },
			(file, args, opts) =>
				spawnStream(
					file,
					args.map((a) => (a === "virsh" ? stand : a)),
					opts,
				),
		);
		let virsh = 0;
		const running = () => {
			try {
				process.kill(virsh, 0);
				return true;
			} catch {
				return false;
			}
		};
		const stop = new AbortController();
		try {
			const read = await storage.readVolume("neo-vms", "a.img", {
				signal: stop.signal,
			});
			read.stream.on("error", () => {});
			virsh = await vi.waitFor(() => {
				const pid = Number(readFileSync(pidFile, "utf8"));
				expect(pid).toBeGreaterThan(0);
				return pid;
			});
			stop.abort();
			await vi.waitFor(() => expect(running()).toBe(false), {
				timeout: 5000,
				interval: 50,
			});
		} finally {
			// where the test fails, the stand-in does not stay behind
			if (virsh > 0 && running()) process.kill(virsh, "SIGKILL");
			rmSync(dir, { recursive: true, force: true });
		}
	});

	// the real shell and pipe, with a stand-in for virsh that has more to say than the pipes in between can take
	test("a reader that stops early leaves no process behind", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-read-volume-"));
		const stand = join(dir, "virsh");
		const pidFile = join(dir, "pids");
		// $$ is this program, $PPID the shell that stands around the pipeline
		writeFileSync(
			stand,
			`#!/bin/sh\necho "$$ $PPID" > '${pidFile}'\nexec head -c 33554432 /dev/zero >&3\n`,
			{ mode: 0o755 },
		);
		const storage = make(
			{
				"vol-dumpxml --pool neo-vms --vol a.img": {
					stdout: dump("33554432"),
				},
			},
			(file, args, opts) =>
				spawnStream(
					file,
					args.map((a) => (a === "virsh" ? stand : a)),
					opts,
				),
		);
		/** Every process there is, as [pid, parent]. */
		const processes = (): number[][] =>
			execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
				.split("\n")
				.map((line) => line.trim().split(/\s+/).map(Number));
		/** The shell of the read and whatever it started. */
		const ofTheRead = (): number[] => {
			const [virsh, shell] = readFileSync(pidFile, "utf8")
				.trim()
				.split(" ")
				.map(Number);
			return processes()
				.filter(
					([pid, parent]) => pid === virsh || pid === shell || parent === shell,
				)
				.map(([pid]) => pid as number);
		};
		let seen: number[] = [];
		try {
			const read = await storage.readVolume("neo-vms", "a.img");
			for await (const _chunk of read.stream) {
				seen = ofTheRead();
				break;
			}
			// the shell, virsh and cat
			expect(seen).toHaveLength(3);
			// (by pid: without their shell they have another parent)
			await vi.waitFor(
				() =>
					expect(
						processes().filter(([pid]) => seen.includes(pid as number)),
					).toEqual([]),
				{ timeout: 5000, interval: 50 },
			);
		} finally {
			for (const pid of seen)
				try {
					process.kill(pid, "SIGKILL");
				} catch {
					// gone, as it should be
				}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("a volume is written from the source through a pipe", async () => {
		const { spawn, calls, received } = fakeSpawn({});
		const storage = make(
			{
				"vol-info --pool neo-vms --vol a.img --bytes": {
					stdout: "Capacity:       1048576 bytes\nAllocation:     0 bytes\n",
				},
				"vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("0", "raw") },
			},
			spawn,
		);
		await storage.writeVolume("neo-vms", "a.img", 5, Readable.from(["hello"]));
		expect(Buffer.concat(received).toString()).toBe("hello");
		expect(calls[0]?.args.join(" ")).toContain(
			"vol-upload --pool neo-vms --vol a.img --file /dev/stdin",
		);
		// the whole file from its start: nothing of it is placed elsewhere
		expect(calls[0]?.args.join(" ")).not.toContain("--offset");
	});

	test("a source that ends early, runs on, or is larger than a raw volume is INVALID", async () => {
		const table = {
			"vol-info --pool neo-vms --vol a.img --bytes": {
				stdout: "Capacity:       1048576 bytes\nAllocation:     0 bytes\n",
			},
			"vol-dumpxml --pool neo-vms --vol a.img": { stdout: dump("0", "raw") },
		};
		const early = make(table, fakeSpawn({}).spawn);
		await expect(
			early.writeVolume("neo-vms", "a.img", 5, Readable.from(["hel"])),
		).rejects.toMatchObject({ code: "INVALID" });
		const long = make(table, fakeSpawn({}).spawn);
		await expect(
			long.writeVolume("neo-vms", "a.img", 5, Readable.from(["hello world"])),
		).rejects.toMatchObject({ code: "INVALID" });
		const spawned = fakeSpawn({});
		const big = make(table, spawned.spawn);
		await expect(
			big.writeVolume(
				"neo-vms",
				"a.img",
				2 * MIB,
				Readable.from([Buffer.alloc(2 * MIB)]),
			),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(spawned.calls).toEqual([]);
	});
});

// C-1 / I-1 of the second-box review: libvirt decides the format of a file in a directory pool by its first bytes, and its volume
// operations run qemu-img with that (`-f qed`, `-f vmdk`, ...: the named file is copied into the result, or grown by a resize). A guest
// writes the first bytes of its raw disk. The driver takes the format from its caller and only lets libvirt act when libvirt agrees.
describe("the declared format decides, never the content", () => {
	/** Every format libvirt 11 takes a file for that names another file (seen on the dev target), and a clean qcow2. */
	const LOOKS = ["qcow2", "qcow", "qed", "vmdk", "cow"];
	const LIBVIRT_OPS = /^vol-(clone|create-from|resize) /;

	function rig(table: Record<string, Reply>, out = "hello") {
		const spawned: { args: string[]; input: Buffer }[] = [];
		const spawn: SpawnStream = (_file, args, opts) => {
			const call = { args, input: Buffer.alloc(0) };
			spawned.push(call);
			const stdout = new PassThrough();
			const stderr = new PassThrough();
			const stdin = new PassThrough();
			stdin.on("data", (chunk: Buffer) => {
				call.input = Buffer.concat([call.input, chunk]);
			});
			let onExit: (code: number | null) => void = () => {};
			const done = (): void => {
				stdout.end(opts?.stdin ? "" : out);
				stderr.end("");
				setImmediate(() => onExit(0));
			};
			if (opts?.stdin) stdin.once("finish", done);
			else setImmediate(done);
			return {
				stdout,
				stderr,
				...(opts?.stdin ? { stdin } : {}),
				kill() {},
				onExit(cb) {
					onExit = cb;
				},
			};
		};
		const { exec, calls } = scripted(table);
		const virsh = createVirsh(exec);
		return {
			storage: createStorage(virsh, createDomains(virsh), spawn),
			calls,
			spawned,
		};
	}
	const spawnedArgs = (spawned: { args: string[] }[]) =>
		spawned.map((s) => s.args.slice(6).join(" "));

	test.each(LOOKS)(
		"a raw volume that libvirt takes for %s is copied byte for byte into a new raw volume, never by libvirt's copy",
		async (looks) => {
			const { storage, calls, spawned } = rig({
				"vol-dumpxml --pool neo-vms --vol a.img": volXml("a.img", looks, 5),
				"vol-create-as --pool neo-vms --name b.img --capacity 5b --format raw":
					{},
				"vol-info --pool neo-vms --vol b.img --bytes": {
					stdout: "Capacity:       5 bytes\nAllocation:     0 bytes\n",
				},
				"vol-dumpxml --pool neo-vms --vol b.img": volXml("b.img", "raw", 5),
			});
			await storage.cloneVolume("neo-vms", "a.img", "b.img", "raw");
			expect(names(calls).filter((c) => LIBVIRT_OPS.test(c))).toEqual([]);
			expect(spawnedArgs(spawned)).toEqual([
				"vol-download --pool neo-vms --vol a.img --file /dev/fd/3",
				"vol-upload --pool neo-vms --vol b.img --file /dev/stdin",
			]);
			expect(spawned[1]?.input.toString()).toBe("hello");
			// a conversion to raw is the same copy; to qcow2 it would need qemu-img to read the content as raw, which libvirt cannot be told
			const raw = rig({
				"vol-dumpxml --pool neo-vms --vol a.img": volXml("a.img", looks, 5),
				"vol-create-as --pool neo-iso --name b.img --capacity 5b --format raw":
					{},
				"vol-info --pool neo-iso --vol b.img --bytes": {
					stdout: "Capacity:       5 bytes\nAllocation:     0 bytes\n",
				},
				"vol-dumpxml --pool neo-iso --vol b.img": volXml("b.img", "raw", 5),
			});
			await raw.storage.convertVolume(
				{ pool: "neo-vms", volume: "a.img", format: "raw" },
				{ pool: "neo-iso", volume: "b.img", format: "raw" },
			);
			expect(names(raw.calls).filter((c) => LIBVIRT_OPS.test(c))).toEqual([]);
			expect(raw.spawned[1]?.input.toString()).toBe("hello");
			const qcow2 = rig({
				"vol-dumpxml --pool neo-vms --vol a.img": volXml("a.img", looks, 5),
			});
			await expect(
				qcow2.storage.convertVolume(
					{ pool: "neo-vms", volume: "a.img", format: "raw" },
					{ pool: "neo-vms", volume: "b.qcow2", format: "qcow2" },
				),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(names(qcow2.calls)).toEqual([
				"vol-dumpxml --pool neo-vms --vol a.img",
			]);
		},
	);

	test.each(LOOKS)(
		"a raw volume that libvirt takes for %s is grown by one zero byte at its new end, never by libvirt's resize",
		async (looks) => {
			const { storage, calls, spawned } = rig({
				"vol-dumpxml --pool neo-vms --vol a.img": volXml(
					"a.img",
					looks,
					16 * MIB,
				),
			});
			await storage.resizeVolume("neo-vms", "a.img", 32 * MIB, "raw");
			expect(names(calls)).toEqual(["vol-dumpxml --pool neo-vms --vol a.img"]);
			expect(spawnedArgs(spawned)).toEqual([
				`vol-upload --pool neo-vms --vol a.img --file /dev/stdin --offset ${32 * MIB - 1} --length 1`,
			]);
			expect(spawned[0]?.input).toEqual(Buffer.alloc(1));
			// never smaller than the file (whatever capacity its first bytes claim)
			const smaller = rig({
				"vol-dumpxml --pool neo-vms --vol a.img": volXml(
					"a.img",
					looks,
					16 * MIB,
				),
			});
			await expect(
				smaller.storage.resizeVolume("neo-vms", "a.img", 8 * MIB, "raw"),
			).rejects.toMatchObject({ code: "INVALID" });
			expect(smaller.spawned).toEqual([]);
		},
	);

	test.each(["raw", "qcow", "qed", "vmdk", "cow"])(
		"a volume declared qcow2 that libvirt takes for %s is refused, and libvirt does nothing with it",
		async (looks) => {
			const { storage, calls, spawned } = rig({
				"vol-dumpxml --pool neo-vms --vol a.qcow2": volXml("a.qcow2", looks),
			});
			for (const attempt of [
				storage.cloneVolume("neo-vms", "a.qcow2", "b.qcow2", "qcow2"),
				storage.resizeVolume("neo-vms", "a.qcow2", 32 * MIB, "qcow2"),
				storage.convertVolume(
					{ pool: "neo-vms", volume: "a.qcow2", format: "qcow2" },
					{ pool: "neo-vms", volume: "b.img", format: "raw" },
				),
			])
				await expect(attempt).rejects.toMatchObject({ code: "INVALID" });
			expect(names(calls).filter((c) => !c.startsWith("vol-dumpxml"))).toEqual(
				[],
			);
			expect(spawned).toEqual([]);
		},
	);

	test("a raw volume libvirt takes for raw is copied, converted and resized by libvirt as before", async () => {
		const { storage, calls } = scripted({
			"vol-dumpxml --pool neo-vms --vol a.img": volXml("a.img", "raw"),
			"vol-clone --pool neo-vms --vol a.img --newname b.img": {},
			"vol-create-from --pool neo-vms --file /dev/stdin --inputpool neo-vms --vol a.img":
				{},
			"vol-info --pool neo-vms --vol a.img --bytes": {
				stdout: `Capacity:       ${16 * MIB} bytes\nAllocation:     4096 bytes\n`,
			},
			"vol-resize --pool neo-vms --vol a.img --capacity 33554432b": {},
		});
		await storage.cloneVolume("neo-vms", "a.img", "b.img", "raw");
		await storage.convertVolume(
			{ pool: "neo-vms", volume: "a.img", format: "raw" },
			{ pool: "neo-vms", volume: "c.qcow2", format: "qcow2" },
		);
		await storage.resizeVolume("neo-vms", "a.img", 32 * MIB, "raw");
		expect(names(calls).filter((c) => LIBVIRT_OPS.test(c))).toEqual([
			"vol-clone --pool neo-vms --vol a.img --newname b.img",
			"vol-create-from --pool neo-vms --file /dev/stdin --inputpool neo-vms --vol a.img",
			"vol-resize --pool neo-vms --vol a.img --capacity 33554432b",
		]);
	});

	test("an unknown declared format is INVALID before libvirt is asked anything", async () => {
		const { storage, calls } = scripted({});
		await expect(
			storage.cloneVolume("neo-vms", "a.img", "b.img", "qed" as never),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(
			storage.resizeVolume("neo-vms", "a.img", MIB, undefined as never),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(calls).toEqual([]);
	});
});

describe("images of a share and of the library that are links", () => {
	let base = "";
	let share = "";
	beforeEach(() => {
		base = realpathSync(mkdtempSync(join(tmpdir(), "neo-share-")));
		share = join(base, "isos");
		mkdirSync(share);
		writeFileSync(join(base, "secret.img"), "secret");
		writeFileSync(join(share, "good.img"), "good");
		symlinkSync("../secret.img", join(share, "x.img"));
	});
	afterEach(() => rmSync(base, { recursive: true, force: true }));
	const pool = () => ({
		"pool-dumpxml --pool neo-nas": {
			stdout: `<pool type='dir'><name>neo-nas</name><target><path>${share}</path></target></pool>`,
		},
	});
	const opened = (calls: { args: string[] }[]) =>
		names(calls).filter((c) => !c.startsWith("pool-dumpxml"));

	test("libvirt is not asked for the bytes of a link, by any way to read an image", async () => {
		const { storage, calls } = scripted(pool());
		const refused = {
			code: "INVALID",
			message: expect.stringContaining("x.img is a link"),
		};
		await expect(storage.readVolume("neo-nas", "x.img")).rejects.toMatchObject(
			refused,
		);
		await expect(
			storage.downloadVolume("neo-nas", "x.img", join(base, "out")),
		).rejects.toMatchObject(refused);
		await expect(
			storage.convertVolume(
				{ pool: "neo-nas", volume: "x.img", format: "raw" },
				{ pool: "neo-vms", volume: "a.img", format: "raw" },
			),
		).rejects.toMatchObject(refused);
		await expect(
			storage.cloneVolume("neo-nas", "x.img", "y.img", "raw"),
		).rejects.toMatchObject(refused);
		await expect(
			storage.lookAtImage({ pool: "neo-nas", volume: "x.img" }),
		).rejects.toMatchObject(refused);
		expect(opened(calls)).toEqual([]);
		expect(existsSync(join(base, "out"))).toBe(false);
	});

	test("an image on a share is read by neod itself, not by libvirt", async () => {
		const { storage, calls } = scripted(pool());
		const read = await storage.readVolume("neo-nas", "good.img");
		expect(read.bytes).toBe(4);
		expect((await read.stream.toArray()).join("")).toBe("good");
		await storage.downloadVolume("neo-nas", "good.img", join(base, "out"));
		expect(readFileSync(join(base, "out"), "utf8")).toBe("good");
		expect(opened(calls)).toEqual([]);
	});

	test("the list names a link and does not look into what it points to", async () => {
		const { storage, calls } = scripted({
			...pool(),
			"vol-list --pool neo-nas": {
				stdout:
					" Name   Path\n-----\n good.img   /s/good.img\n x.img   /s/x.img\n",
			},
			"vol-dumpxml --pool neo-nas --vol good.img": volXml("good.img", "raw", 4),
		});
		expect(
			(await storage.volumes("neo-nas")).map((v) => [v.name, v.capacityBytes]),
		).toEqual([
			["good.img", 4],
			["x.img", 0],
		]);
		expect(names(calls)).not.toContain(
			"vol-dumpxml --pool neo-nas --vol x.img",
		);
	});

	test("the library is looked at too, before libvirt reads it", async () => {
		const looked: string[] = [];
		const { exec, calls } = scripted({});
		const virsh = createVirsh(exec);
		const refuse = async (dir: string, name: string): Promise<never> => {
			looked.push(`${dir}/${name}`);
			throw new NeoError("INVALID", `${name} is a link`);
		};
		const storage = createStorage(virsh, createDomains(virsh), undefined, {
			files: { isLink: async () => true, look: refuse, open: refuse },
		});
		await expect(
			storage.downloadVolume("neo-iso", "x.img", "/var/lib/neo/staging/x"),
		).rejects.toMatchObject({ code: "INVALID" });
		await expect(storage.readVolume("neo-iso", "x.img")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(looked[0]).toMatch(/\/neo-iso\/x\.img$/);
		expect(calls).toEqual([]);
	});

	test("a library whose own folder is a link works for all that reads it; a link in it does not", async () => {
		const library = join(base, "library");
		symlinkSync("isos", library);
		const { exec, calls } = scripted({
			"vol-list --pool neo-iso": {
				stdout:
					" Name   Path\n-----\n good.img   /l/good.img\n x.img   /l/x.img\n",
			},
			"pool-refresh --pool neo-iso": {},
			"vol-dumpxml --pool neo-iso --vol good.img": volXml("good.img", "raw", 4),
			[`vol-download --pool neo-iso --vol good.img --file ${base}/out --sparse`]:
				{},
		});
		const virsh = createVirsh(exec);
		const storage = createStorage(virsh, createDomains(virsh), undefined, {
			libraryDir: library,
		});
		expect(
			(await storage.volumes("neo-iso")).map((v) => [v.name, v.capacityBytes]),
		).toEqual([
			["good.img", 4],
			["x.img", 0],
		]);
		await storage.downloadVolume("neo-iso", "good.img", join(base, "out"));
		expect(names(calls).at(-1)).toMatch(/^vol-download/);
		expect(
			await storage.lookAtImage({ pool: "neo-iso", volume: "good.img" }),
		).toMatch(/^\d+:\d+$/);
		await expect(
			storage.lookAtImage({ pool: "neo-iso", volume: "x.img" }),
		).rejects.toMatchObject({ code: "INVALID" });
	});
});

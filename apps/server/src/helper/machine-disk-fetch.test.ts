import { createHash, randomBytes } from "node:crypto";
import {
	linkSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	AGENT_HELPER_OPS,
	DISK_FILE_THERE,
	MachineDiskFetchArgs,
	NeoError,
} from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import type { DriveKit, UnitCall } from "./drive-kit.js";
import {
	type DiskFetchDeps,
	DiskFetchRequest,
	runDiskFetch,
} from "./machine-disk-child.js";
import {
	createMachineDiskFetchModule,
	type MachineDiskFetchDeps,
} from "./machine-disk-fetch.js";

// The copy of a machine's disk out of a folder neod does not keep. Nothing here runs libvirt or a unit: libvirt's files are text, and
// the child works on a temporary folder.

let base: string;
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "neo-disk-fetch-")));
	mkdirSync(join(base, "ssd"));
	mkdirSync(join(base, "pool"));
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

const MIB = 2 ** 20;
const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const childDeps = (over: Partial<DiskFetchDeps> = {}): DiskFetchDeps => ({
	mounted: async () => true,
	freeBytes: async () => 2 ** 40,
	...over,
});

describe("the child", () => {
	const source = () => join(base, "ssd", "vm-1.raw");
	const target = () => join(base, "pool", "vm-1.raw");
	const copy = (over: Partial<DiskFetchDeps> = {}, others: string[] = []) =>
		runDiskFetch(
			{ action: "copy", path: source(), others, to: target(), mount: "/d" },
			childDeps(over),
		);

	test("copies the whole file, leaves the empty parts out, and says its hash", async () => {
		const data = Buffer.concat([
			randomBytes(MIB),
			Buffer.alloc(24 * MIB),
			randomBytes(100),
		]);
		writeFileSync(source(), data);
		const done = await copy();
		expect(done).toMatchObject({
			ok: true,
			bytes: data.length,
			sha256: sha(data),
		});
		expect(readFileSync(target()).equals(data)).toBe(true);
		expect(statSync(target()).blocks * 512).toBeLessThan(12 * MIB);
	});

	test("a file that ends in an empty part keeps its length", async () => {
		writeFileSync(source(), randomBytes(MIB));
		truncateSync(source(), 20 * MIB);
		expect(await copy()).toMatchObject({ ok: true, bytes: 20 * MIB });
		expect(statSync(target()).size).toBe(20 * MIB);
	});

	test("nobody else can read the new file at any moment", async () => {
		writeFileSync(source(), randomBytes(5 * MIB));
		const modes: number[] = [];
		await copy({
			onBlock: async () => void modes.push(statSync(target()).mode & 0o777),
		});
		modes.push(statSync(target()).mode & 0o777);
		expect(new Set(modes)).toEqual(new Set([0o600]));
	});

	test("a link anywhere on the way is not followed", async () => {
		mkdirSync(join(base, "real"));
		writeFileSync(join(base, "real", "vm-1.raw"), "x");
		symlinkSync(join(base, "real", "vm-1.raw"), source());
		expect(await copy()).toEqual({ ok: false, refusal: "link" });
		symlinkSync(join(base, "real"), join(base, "way"));
		expect(
			await runDiskFetch(
				{
					action: "look",
					path: join(base, "way", "vm-1.raw"),
					others: [],
					head: true,
				},
				childDeps(),
			),
		).toEqual({ ok: false, refusal: "link" });
		expect(readdirSync(join(base, "pool"))).toEqual([]);
	});

	test("only a plain file with one name, which no other machine has under another", async () => {
		expect(await copy()).toEqual({ ok: false, refusal: "missing" });
		mkdirSync(source());
		expect(await copy()).toEqual({ ok: false, refusal: "not-a-file" });
		rmSync(source(), { recursive: true });
		writeFileSync(source(), "x");
		const other = join(base, "other.raw");
		symlinkSync(source(), other);
		expect(await copy({}, [other])).toEqual({ ok: false, refusal: "shared" });
		expect(await copy({}, ["/nowhere/x.raw"])).toMatchObject({ ok: true });
		rmSync(target());
		linkSync(source(), join(base, "ssd", "second.raw"));
		expect(await copy()).toEqual({ ok: false, refusal: "twin" });
	});

	test("a device is refused", async () => {
		expect(
			await runDiskFetch(
				{ action: "look", path: "/dev/null", others: [], head: true },
				childDeps(),
			),
		).toEqual({ ok: false, refusal: "not-a-file" });
	});

	test("a file that is there is not touched", async () => {
		writeFileSync(source(), "new");
		writeFileSync(target(), "somebody's");
		expect(await copy()).toEqual({ ok: false, refusal: "exists" });
		expect(readFileSync(target(), "utf8")).toBe("somebody's");
	});

	test("nothing is made on a disk that is not there or has no room", async () => {
		writeFileSync(source(), randomBytes(MIB));
		expect(await copy({ mounted: async () => false })).toEqual({
			ok: false,
			refusal: "not-mounted",
		});
		expect(await copy({ freeBytes: async () => 1000 })).toEqual({
			ok: false,
			refusal: "no-room",
		});
		expect(readdirSync(join(base, "pool"))).toEqual([]);
	});

	test("a file that is written to while it is copied is not kept", async () => {
		writeFileSync(source(), randomBytes(9 * MIB));
		let n = 0;
		expect(
			await copy({
				onBlock: async () => {
					n += 1;
					if (n === 2) writeFileSync(source(), "x", { flag: "r+" });
				},
			}),
		).toEqual({ ok: false, refusal: "changed" });
		expect(readdirSync(join(base, "pool"))).toEqual([]);
	});

	test("a copy that was taken away ends, and leaves a new file of that name alone", async () => {
		writeFileSync(source(), randomBytes(5 * MIB));
		expect(
			await copy({
				onBlock: async () => {
					rmSync(target());
					writeFileSync(target(), "somebody's");
				},
			}),
		).toEqual({ ok: false, refusal: "stopped" });
		expect(readFileSync(target(), "utf8")).toBe("somebody's");
	});

	test("a disk that is full in the middle is said to be full, and the unfinished copy goes", async () => {
		writeFileSync(source(), randomBytes(MIB));
		expect(
			await copy({
				onBlock: async () => {
					throw Object.assign(new Error("write"), { code: "ENOSPC" });
				},
			}),
		).toEqual({ ok: false, refusal: "no-room" });
		expect(readdirSync(join(base, "pool"))).toEqual([]);
	});

	test("the stamp of a copy is the one of the next look, until the file is used", async () => {
		writeFileSync(source(), randomBytes(MIB));
		const look = async () => {
			const seen = await runDiskFetch(
				{ action: "look", path: source(), others: [], head: true },
				childDeps(),
			);
			return seen.ok ? seen.stamp : "";
		};
		const done = await copy();
		expect(await look()).toBe(done.ok ? done.stamp : "?");
		// written to and given its old size and time again: the time of the change tells
		const { atime, mtime } = statSync(source());
		writeFileSync(source(), "x", { flag: "r+" });
		utimesSync(source(), atime, mtime);
		expect(await look()).not.toBe(done.ok ? done.stamp : "?");
	});

	test("a failure takes the unfinished copy away", async () => {
		writeFileSync(source(), randomBytes(MIB));
		await expect(
			copy({
				onBlock: async () => {
					throw new Error("the disk is full");
				},
			}),
		).rejects.toThrow("the disk is full");
		expect(readdirSync(join(base, "pool"))).toEqual([]);
	});

	test("a request with a path that is not plain is no request", () => {
		for (const path of ["/a/../b", "a/b", "/a/./b", "/a\0b", "/"])
			expect(
				DiskFetchRequest.safeParse({
					action: "look",
					path,
					others: [],
					head: false,
				}).success,
				path,
			).toBe(false);
	});
});

const UUID = "11111111-2222-4333-8444-000000000001";
const FILE = "/mnt/ssd/vm-disk0.qcow2";
const STAMP = "1:2:10:3:4:1";

const xml = (
	over: {
		name?: string;
		uuid?: string;
		file?: string;
		disk?: string;
		inside?: string;
		more?: string;
		metadata?: string;
		format?: string;
	} = {},
) => `<!-- <disk type='file'><source file='/etc/shadow'/><target dev='vda'/></disk> -->
<domain type='kvm'>
  <name>${over.name ?? "vm-1"}</name>
  <uuid>${over.uuid ?? UUID}</uuid>
  <metadata>${over.metadata ?? ""}</metadata>
  <devices>
    <disk ${over.disk ?? "type='file' device='disk'"}>
      <driver name='qemu' type='${over.format ?? "qcow2"}'/>
      <source file='${over.file ?? FILE}'/>${over.inside ?? ""}
      <target dev='vda' bus='virtio'/>
    </disk>${over.more ?? ""}
  </devices>
</domain>`;

function rig(
	opts: {
		files?: Record<string, string>;
		dirs?: Record<string, string[]>;
		busy?: string;
		/** Runs while the child copies. */
		during?: (files: Record<string, string>) => void;
	} = {},
) {
	const files: Record<string, string> = {
		"/etc/libvirt/qemu/vm-1.xml": xml(),
		...opts.files,
	};
	const units: UnitCall[] = [];
	const keys: string[] = [];
	const kit = {
		async unit(_scope: string, call: UnitCall) {
			units.push(call);
			opts.during?.(files);
			return {
				code: 0,
				stdout: JSON.stringify({
					ok: true,
					bytes: 10,
					allocatedBytes: 5,
					stamp: STAMP,
					head: "QUJD",
					...(call.args[1]?.includes('"copy"')
						? { sha256: "a".repeat(64) }
						: {}),
				}),
			};
		},
		async exclusive<T>(key: string, run: () => Promise<T>) {
			keys.push(key);
			return run();
		},
		requireFree(key: string) {
			keys.push(`free ${key}`);
		},
	} as unknown as DriveKit;
	const deps: MachineDiskFetchDeps = {
		readText: async (path) => files[path] ?? null,
		readdir: async (dir) =>
			opts.dirs?.[dir] ??
			Object.keys(files)
				.filter((f) => f.slice(0, f.lastIndexOf("/")) === dir)
				.map((f) => f.slice(dir.length + 1)),
		written: async () => null,
		hostBusy: async () => {
			if (opts.busy) throw new NeoError("CONFLICT", opts.busy);
		},
		node: "/usr/bin/node",
	};
	const { ops } = createMachineDiskFetchModule(kit, deps);
	const args = { name: "vm-1", uuid: UUID, target: "vda" };
	const request = () => JSON.parse(units.at(-1)?.args[1] ?? "{}");
	return {
		units,
		keys,
		request,
		look: () => ops["machine.disk.look"]?.(args),
		fetch: (over: Partial<MachineDiskFetchArgs> = {}) =>
			ops["machine.disk.fetch"]?.({
				...args,
				place: "disk1",
				volume: "vm-1.qcow2",
				...over,
			}),
	};
}

describe("machine.disk.fetch", () => {
	test("takes no path from its caller, and is no operation of a second box", () => {
		const args = {
			name: "vm-1",
			uuid: UUID,
			target: "vda",
			place: "disk1",
			volume: "vm-1.qcow2",
		};
		expect(MachineDiskFetchArgs.safeParse(args).success).toBe(true);
		for (const bad of [
			{ path: "/etc/shadow" },
			{ volume: "../x" },
			{ volume: "a/b" },
			{ place: "disk9" },
			{ place: "/mnt" },
			{ name: "../vm" },
			{ target: "vda/../x" },
		])
			expect(
				MachineDiskFetchArgs.safeParse({ ...args, ...bad }).success,
				JSON.stringify(bad),
			).toBe(false);
		expect(AGENT_HELPER_OPS as readonly string[]).not.toContain(
			"machine.disk.fetch",
		);
		expect(AGENT_HELPER_OPS as readonly string[]).not.toContain(
			"machine.disk.look",
		);
	});

	test("the path is the one of libvirt's definition, and the unit can write to the place only", async () => {
		const r = rig();
		expect(await r.fetch()).toEqual({
			path: FILE,
			bytes: 10,
			sha256: "a".repeat(64),
			stamp: STAMP,
		});
		expect(r.request()).toEqual({
			action: "copy",
			path: FILE,
			others: [],
			to: "/srv/disks/disk1/neod/machines/vm-1.qcow2",
			mount: "/srv/disks/disk1",
		});
		expect(r.units[0]?.properties).toEqual([
			"ProtectSystem=strict",
			"ProtectHome=read-only",
			"CapabilityBoundingSet=CAP_DAC_READ_SEARCH",
			"DevicePolicy=closed",
			"MemoryMax=1G",
			"ReadWritePaths=/srv/disks/disk1/neod/machines",
		]);
		expect(r.keys).toEqual(["free slot:disk1", "copy:disk1:vm-1"]);
		await r.fetch({ place: "system" });
		expect(r.request()).toMatchObject({
			to: "/var/lib/libvirt/images/neo-vms/vm-1.qcow2",
			mount: null,
		});
	});

	test("a look writes nothing anywhere", async () => {
		const r = rig({ files: { "/run/libvirt/qemu/vm-1.xml": xml() } });
		expect(await r.look()).toEqual({
			path: FILE,
			format: "qcow2",
			bytes: 10,
			allocatedBytes: 5,
			head: "QUJD",
			stamp: STAMP,
		});
		expect(r.units[0]?.kind).toBe("read");
		expect(r.units[0]?.properties?.join()).not.toContain("ReadWritePaths");
	});

	test.each([
		["another machine of that name", xml({ uuid: UUID.replace("1", "2") })],
		["a device", xml({ disk: "type='block' device='disk'" })],
		["a CD", xml({ disk: "type='file' device='cdrom'" })],
		["a volume of a pool", xml({ disk: "type='volume' device='disk'" })],
		["a read-only disk", xml({ inside: "<readonly/>" })],
		["a shared disk", xml({ inside: "<shareable/>" })],
		[
			"a disk on a base image",
			xml({
				inside:
					"<backingStore type='file'><format type='qcow2'/><source file='/mnt/ssd/base.qcow2'/></backingStore>",
			}),
		],
		[
			"a disk libvirt encrypts",
			xml({ inside: "<encryption format='luks'><secret/></encryption>" }),
		],
		[
			"a part of a file",
			xml({
				inside:
					"<x/><slices><slice type='storage' offset='9' size='9'/></slices>",
			}),
		],
		["another format", xml({ format: "vmdk" })],
		[
			"the same file twice in the machine",
			xml({
				more: `<disk type='file' device='disk'><source file='${FILE}'/><target dev='vdb'/></disk>`,
			}),
		],
		...[
			"/etc/shadow",
			"/var/lib/neo/neo.db",
			"/var/lib/libvirt/images/neo-vms/vm-1.qcow2",
			"/srv/disks/disk2/neod/machines/vm-1.qcow2",
			"/srv/disks/disk2/neod/drop/x",
			"/dev/sdb",
			"/proc/1/mem",
			"/mnt/ssd/../../etc/shadow",
			"mnt/x",
		].map((file) => [`the file ${file}`, xml({ file })]),
	])("refuses %s before anything is opened", async (_what, text) => {
		const r = rig({ files: { "/etc/libvirt/qemu/vm-1.xml": text as string } });
		await expect(r.fetch()).rejects.toBeInstanceOf(NeoError);
		await expect(r.look()).rejects.toBeInstanceOf(NeoError);
		expect(r.units).toEqual([]);
	});

	test("what a user can write into a definition is not read as a disk", async () => {
		const r = rig({
			files: {
				"/etc/libvirt/qemu/vm-1.xml": xml({
					metadata:
						"<x><disk type='file'><source file='/etc/shadow'/><target dev='vda'/></disk></x>",
				}),
			},
		});
		expect(await r.fetch()).toMatchObject({ path: FILE });
	});

	test("a name with a sign in it is read as it is", async () => {
		const r = rig({
			files: {
				"/etc/libvirt/qemu/vm-1.xml": xml({ file: "/mnt/a &amp; b/x.qcow2" }),
			},
		});
		expect(await r.fetch()).toMatchObject({ path: "/mnt/a & b/x.qcow2" });
	});

	test("a file another machine names, defined or running, is refused; the others' files are given to the child", async () => {
		const other = xml({ name: "vm-2", uuid: UUID.replace(/1$/, "2") });
		for (const folder of ["/etc/libvirt/qemu", "/run/libvirt/qemu"]) {
			const r = rig({ files: { [`${folder}/vm-2.xml`]: other } });
			await expect(r.fetch(), folder).rejects.toMatchObject({
				code: "CONFLICT",
				message: "Another machine uses the same file",
			});
		}
		const r = rig({
			files: {
				"/etc/libvirt/qemu/vm-2.xml": xml({
					name: "vm-2",
					file: "/mnt/link.qcow2",
				}),
			},
		});
		await r.fetch();
		expect(r.request().others).toEqual(["/mnt/link.qcow2"]);
	});

	test("a volume of any pool another machine names is the file in that pool's folder", async () => {
		const other = xml({
			name: "vm-2",
			uuid: UUID.replace(/1$/, "2"),
			disk: "type='volume' device='disk'",
		}).replace(`file='${FILE}'`, "pool='hand-made' volume='vm-disk0.qcow2'");
		const pool = (path: string) =>
			`<pool type='dir'><name>hand-made</name><target><path>${path}</path></target></pool>`;
		const files = { "/etc/libvirt/qemu/vm-2.xml": other };
		await expect(
			rig({
				files: {
					...files,
					"/etc/libvirt/storage/hand-made.xml": pool("/mnt/ssd"),
				},
			}).fetch(),
		).rejects.toThrow("Another machine uses the same file");
		const r = rig({
			files: { ...files, "/etc/libvirt/storage/hand-made.xml": pool("/mnt/b") },
		});
		await r.fetch();
		expect(r.request().others).toEqual(["/mnt/b/vm-disk0.qcow2"]);
	});

	test("more files of other machines than can be compared are a refusal, not a shorter list", async () => {
		const many = (n: number) =>
			rig({
				files: {
					"/etc/libvirt/qemu/vm-2.xml": xml({
						name: "vm-2",
						file: "/mnt/x",
						more: Array.from(
							{ length: n },
							(_, i) =>
								`<disk><source file='/mnt/${"d".repeat(90)}${i}'/></disk>`,
						).join(""),
					}),
				},
			});
		const some = many(900);
		await some.fetch();
		expect(some.request().others).toHaveLength(901);
		const r = many(1200);
		await expect(r.fetch()).rejects.toThrow(/more disk files than neod can/);
		expect(r.units).toEqual([]);
	});

	test("the machine is off, without a saved state and without snapshots", async () => {
		for (const [opts, words] of [
			[{ files: { "/run/libvirt/qemu/vm-1.xml": xml() } }, /is running/],
			[
				{ dirs: { "/var/lib/libvirt/qemu/save": ["vm-1.save"] } },
				/saved state/,
			],
			[
				{ dirs: { "/var/lib/libvirt/qemu/snapshot/vm-1": ["a.xml"] } },
				/snapshots/,
			],
			[{ busy: "neod is being updated" }, /being updated/],
		] as const) {
			const r = rig(opts as never);
			await expect(r.fetch()).rejects.toThrow(words);
			expect(r.units).toEqual([]);
		}
	});

	test("a machine that started or changed while its disk was copied fails the copy", async () => {
		await expect(
			rig({
				during: (files) => {
					files["/run/libvirt/qemu/vm-1.xml"] = xml();
				},
			}).fetch(),
		).rejects.toThrow(/is running/);
		await expect(
			rig({
				during: (files) => {
					files["/etc/libvirt/qemu/vm-1.xml"] = xml({ file: "/mnt/b.qcow2" });
				},
			}).fetch(),
		).rejects.toThrow(/was changed/);
	});

	test("what the child refuses is said in words", async () => {
		const r = rig();
		const module = createMachineDiskFetchModule(
			{
				unit: async () => ({
					code: 0,
					stdout: JSON.stringify({ ok: false, refusal: "exists" }),
				}),
				exclusive: (_key: string, run: () => Promise<unknown>) => run(),
				requireFree: () => {},
			} as unknown as DriveKit,
			{
				readText: async (p) =>
					p === "/etc/libvirt/qemu/vm-1.xml" ? xml() : null,
				readdir: async () => [],
				written: async () => null,
				hostBusy: async () => {},
				node: "node",
			},
		);
		expect(r.units).toEqual([]);
		await expect(
			module.ops["machine.disk.fetch"]?.({
				name: "vm-1",
				uuid: UUID,
				target: "vda",
				place: "system",
				volume: "x.qcow2",
			}),
		).rejects.toMatchObject({ code: "CONFLICT", message: DISK_FILE_THERE });
	});
});

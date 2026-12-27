import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	defaultMachineDisksDeps,
	type MachineDisksDeps,
	readMachineDisks,
} from "./machine-disks.js";

// Which devices of the host a virtual machine or a storage pool of libvirt names. No libvirt here: the files and links are a
// picture in memory.

const fail = (code: string) => Object.assign(new Error(code), { code });

function host(
	files: Record<string, string | null>,
	links: Record<string, string> = {},
	/** The block devices below a SCSI address, by their folder in /sys. */
	scsi: Record<string, string[]> = {},
): MachineDisksDeps {
	return {
		readdir: async (dir) => {
			if (dir.startsWith("/sys/class/scsi_device/")) {
				const found = scsi[dir];
				if (!found) throw fail("ENOENT");
				return found;
			}
			const names = Object.keys(files)
				.filter((p) => p.startsWith(`${dir}/`))
				.map((p) => p.slice(dir.length + 1))
				.filter((n) => !n.includes("/"));
			if (names.length === 0) throw fail("ENOENT");
			return names;
		},
		readText: async (path) => files[path] ?? null,
		readlink: async (path) => {
			const target = links[path];
			if (target !== undefined) return target;
			throw fail("EINVAL");
		},
	};
}

const block = (dev: string) =>
	`<domain><devices><disk type='block' device='disk'><source dev='${dev}'/><target dev='vdb'/></disk></devices></domain>`;

describe("the disks of the virtual machines", () => {
	it("are none where libvirt is not there", async () => {
		expect(await readMachineDisks(host({}))).toEqual([]);
	});

	it("takes the devices of machines, running ones and storage pools name", async () => {
		const disks = await readMachineDisks(
			host({
				"/etc/libvirt/qemu/a.xml": block("/dev/sdb"),
				"/etc/libvirt/qemu/b.xml": `<domain><disk type="file"><source file="/dev/sdc1"/></disk><rng><backend model='random'>/dev/urandom</backend></rng></domain>`,
				"/run/libvirt/qemu/c.xml": block("/dev/sdd"),
				"/etc/libvirt/storage/p.xml": `<pool type='disk'><source><device path='/dev/sde'/></source></pool>`,
				"/etc/libvirt/qemu/notes.txt": "/dev/sdz",
			}),
		);
		expect(disks?.sort()).toEqual([
			"/dev/sdb",
			"/dev/sdc1",
			"/dev/sdd",
			"/dev/sde",
			"/dev/urandom",
		]);
	});

	it("follows a block device's path also where it does not start in /dev", async () => {
		const disks = await readMachineDisks(
			host(
				{
					"/etc/libvirt/qemu/a.xml": block("/var/lib/links/disk"),
					"/etc/libvirt/qemu/b.xml": `<domain><devices><disk type="block"><source startupPolicy="optional" dev="/srv/other"/></disk><disk type='file'><source file='/var/lib/libvirt/images/b.qcow2'/></disk><interface type='direct'><source dev='enp1s0'/></interface></devices></domain>`,
				},
				{ "/proc/1/root/var/lib/links/disk": "/dev/sdf" },
			),
		);
		// What a path that is no link ends at is itself; no drive is called so.
		expect(disks?.sort()).toEqual([
			"/dev/sdf",
			"/srv/other",
			"/var/lib/libvirt/images/b.qcow2",
		]);
	});

	it("follows a disk that is named as a file, too: the file can be a link to a device", async () => {
		const disks = await readMachineDisks(
			host(
				{
					"/etc/libvirt/qemu/a.xml": `<domain><devices><disk type='file'><source file='/var/lib/libvirt/images/a.img'/></disk><disk type='file'><source file="/var/lib/libvirt/images/own.qcow2"/></disk></devices></domain>`,
				},
				{ "/proc/1/root/var/lib/libvirt/images/a.img": "/dev/sdg" },
			),
		);
		expect(disks).toContain("/dev/sdg");
		expect(disks?.filter((d) => d.startsWith("/dev/"))).toEqual(["/dev/sdg"]);
	});

	// A link below the host's root is read one name at a time: an absolute one in the middle of a path would otherwise be
	// looked up from the helper's own root, whose /dev is not the host's.
	it.each([
		["absolute", "/dev/disk/by-id"],
		["relative", "../../dev/disk/by-id"],
	])("follows an %s link to a folder on the way", async (_, target) => {
		const disks = await readMachineDisks(
			host(
				{ "/etc/libvirt/qemu/a.xml": block("/var/links/ata-x") },
				{
					"/proc/1/root/var/links": target,
					"/proc/1/root/dev/disk/by-id/ata-x": "../../sdh",
				},
			),
		);
		expect(disks).toEqual(["/dev/sdh"]);
	});

	it.each(["EACCES", "ESTALE", "EIO"])(
		"says it cannot tell when a file's link cannot be read (%s)",
		async (code) => {
			const deps = host({
				"/etc/libvirt/qemu/a.xml": `<domain><disk><source file='/mnt/share/vm.img'/></disk></domain>`,
			});
			const read = deps.readlink;
			deps.readlink = async (path) => {
				if (path.endsWith("/vm.img")) throw fail(code);
				return read(path);
			};
			expect(await readMachineDisks(deps)).toBeNull();
		},
	);

	it("says it cannot tell when a path does not answer, and does not ask it a second time", async () => {
		const deps = host({
			"/etc/libvirt/qemu/a.xml": `<domain><disk><source file='/mnt/hung/vm.img'/></disk></domain>`,
		});
		let asked = 0;
		let answer: (error: Error) => void = () => {};
		const read = deps.readlink;
		deps.readlink = async (path) => {
			if (!path.endsWith("/vm.img")) return read(path);
			asked += 1;
			return new Promise<string>((_, reject) => {
				answer = reject;
			});
		};
		deps.timeoutMs = 20;
		expect(await readMachineDisks(deps)).toBeNull();
		expect(await readMachineDisks(deps)).toBeNull();
		expect(asked).toBe(1);
		// Once it has answered, it is asked again.
		answer(fail("EINVAL"));
		await new Promise((resolve) => setImmediate(resolve));
		deps.readlink = read;
		expect(await readMachineDisks(deps)).toEqual(["/mnt/hung/vm.img"]);
	});

	it("follows a link to the device, as the host has it", async () => {
		const disks = await readMachineDisks(
			host(
				{
					"/etc/libvirt/qemu/a.xml": block(
						"/dev/disk/by-id/ata-ST4000 &amp; spare",
					),
				},
				{
					"/proc/1/root/dev/disk/by-id/ata-ST4000 & spare": "../../sdb",
				},
			),
		);
		expect(disks).toEqual(["/dev/sdb"]);
	});

	it("takes the disk a machine has by its SCSI address", async () => {
		const xml = `<domain><devices><hostdev mode='subsystem' type='scsi' managed='no'>
  <source>
    <adapter name='scsi_host2'/>
    <address bus='0' target='1' unit='3'/>
  </source>
  <address type='drive' controller='0' bus='0' target='0' unit='0'/>
</hostdev></devices></domain>`;
		const deps = host(
			{ "/etc/libvirt/qemu/a.xml": xml },
			{},
			{
				"/sys/class/scsi_device/2:0:1:3/device/block": ["sdf"],
			},
		);
		expect(await readMachineDisks(deps)).toEqual(["/dev/sdf"]);
		const gone = host({ "/etc/libvirt/qemu/a.xml": xml });
		expect(await readMachineDisks(gone)).toEqual([]);
	});

	it("skips a file that is gone when it is opened", async () => {
		const deps = host({
			"/etc/libvirt/qemu/a.xml": block("/dev/sdb"),
			"/run/libvirt/qemu/b.xml": block("/dev/sdc"),
		});
		const read = deps.readText;
		// A machine that stops between the listing and the reading.
		deps.readText = async (path) => {
			if (path.startsWith("/run/")) throw fail("ENOENT");
			return read(path);
		};
		expect(await readMachineDisks(deps)).toEqual(["/dev/sdb"]);
	});

	it.each(["ENOTDIR", "ENAMETOOLONG"])(
		"takes text that is no path to a device for none (%s)",
		async (code) => {
			const deps = host({
				"/etc/libvirt/qemu/a.xml": "<title>/dev/sdb is mine</title>",
			});
			deps.readlink = async () => {
				throw fail(code);
			};
			expect(await readMachineDisks(deps)).toEqual([]);
		},
	);

	it("keeps a path that is not there as it is", async () => {
		const deps = host({ "/etc/libvirt/qemu/a.xml": block("/dev/gone") });
		deps.readlink = async () => {
			throw fail("ENOENT");
		};
		expect(await readMachineDisks(deps)).toEqual(["/dev/gone"]);
	});

	it.each([
		[
			"a folder cannot be listed",
			(d: MachineDisksDeps) => {
				d.readdir = async () => {
					throw fail("EACCES");
				};
			},
		],
		[
			"a file cannot be read",
			(d: MachineDisksDeps) => {
				d.readText = async () => null;
			},
		],
		[
			"a link cannot be followed",
			(d: MachineDisksDeps) => {
				d.readlink = async () => {
					throw fail("EACCES");
				};
			},
		],
		[
			"links go round",
			(d: MachineDisksDeps) => {
				d.readlink = async () => "a";
			},
		],
	])("says it cannot tell when %s", async (_, spoil) => {
		const deps = host({ "/etc/libvirt/qemu/a.xml": block("/dev/sdb") });
		spoil(deps);
		expect(await readMachineDisks(deps)).toBeNull();
	});
});

describe("the reading of one of libvirt's files", () => {
	it("takes a file over 1 MiB for unreadable, and says when a file is gone", async () => {
		const dir = mkdtempSync(join(tmpdir(), "neo-machines-"));
		try {
			const { readText } = defaultMachineDisksDeps();
			writeFileSync(join(dir, "whole.xml"), "x".repeat(1024 * 1024));
			writeFileSync(join(dir, "long.xml"), "x".repeat(1024 * 1024 + 1));
			expect((await readText(join(dir, "whole.xml")))?.length).toBe(
				1024 * 1024,
			);
			expect(await readText(join(dir, "long.xml"))).toBeNull();
			await expect(readText(join(dir, "gone.xml"))).rejects.toMatchObject({
				code: "ENOENT",
			});
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

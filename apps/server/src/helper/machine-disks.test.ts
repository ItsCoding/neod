import { describe, expect, it } from "vitest";
import { type MachineDisksDeps, readMachineDisks } from "./machine-disks.js";

// Which devices of the host a virtual machine or a storage pool of libvirt names. No libvirt here: the files and links are a
// picture in memory.

const fail = (code: string) => Object.assign(new Error(code), { code });

function host(
	files: Record<string, string | null>,
	links: Record<string, string> = {},
): MachineDisksDeps {
	return {
		readdir: async (dir) => {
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

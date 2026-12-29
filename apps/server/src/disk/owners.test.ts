import { readFileSync } from "node:fs";
import type { ContainerRecord, PoolInfo } from "@neo/host";
import { describe, expect, test } from "vitest";
import {
	collectOwnerSources,
	DiskOwners,
	type OwnerDeps,
	type OwnerSources,
	ownersFor,
	plannedBinds,
} from "./owners.js";

// Fixtures: what `docker inspect` (through the Docker driver), `virsh dumpxml` and the stacks service say on a host with a
// gluetun stack that has a jDownloader, a stopped container with a named volume, a loose container, a stack that was never
// deployed, and two machines.

const fixture = (name: string): string =>
	readFileSync(
		new URL(
			`../../../../packages/host/test/fixtures/libvirt/${name}`,
			import.meta.url,
		),
		"utf8",
	);

const container = (
	over: Partial<ContainerRecord> & { name: string },
): ContainerRecord => ({
	id: over.name,
	stack: null,
	project: null,
	service: null,
	image: "x:1",
	state: "running",
	health: null,
	exitCode: null,
	startedAt: null,
	restartCount: 0,
	ports: [],
	networks: [],
	labels: {},
	imageId: "sha256:x",
	mounts: [],
	...over,
});

const CONTAINERS: ContainerRecord[] = [
	container({
		name: "gluetun-jdownloader-1",
		project: "gluetun",
		service: "jdownloader",
		mounts: [
			{
				type: "bind",
				source: "/srv/stacks/gluetun/downloads",
				target: "/output",
				rw: true,
				volume: null,
			},
			{
				type: "bind",
				source: "/srv/stacks/gluetun/config",
				target: "/config",
				rw: false,
				volume: null,
			},
		],
	}),
	container({
		name: "gluetun-gluetun-1",
		project: "gluetun",
		service: "gluetun",
		mounts: [
			{
				type: "bind",
				source: "/srv/stacks/gluetun/downloads",
				target: "/downloads",
				rw: false,
				volume: null,
			},
		],
	}),
	container({
		name: "paperless-db-1",
		project: "paperless",
		service: "db",
		state: "exited",
		mounts: [
			{
				type: "volume",
				source: "/var/lib/docker/volumes/paperless_pgdata/_data",
				target: "/var/lib/postgresql/data",
				rw: true,
				volume: "paperless_pgdata",
			},
		],
	}),
	container({
		name: "scratch",
		mounts: [
			{
				type: "bind",
				source: "/mnt/neo/media/incoming",
				target: "/in",
				rw: true,
				volume: null,
			},
		],
	}),
	container({ name: "no-mounts" }),
	// a bind of the whole host root would own everything: never an owner
	container({
		name: "rootfs",
		mounts: [
			{ type: "bind", source: "/", target: "/host", rw: false, volume: null },
		],
	}),
];

const COMPOSE_MEDIA = `
services:
  indexer:
    image: x
    volumes:
      - ./data:/data
      - /mnt/neo/media/library:/library:ro
      - cache:/cache
      - "\${HOME}/x:/x"
  web:
    image: y
    volumes:
      - type: bind
        source: ../shared
        target: /shared
        read_only: true
      - type: volume
        source: cache
        target: /c
volumes:
  cache: {}
`;

const XML_DEBIAN = `<domain type='kvm'><name>dev-debian-01</name><uuid>1</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/dev-debian-01-disk0.qcow2'/>
<backingStore type='file'><format type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/base-debian.qcow2'/><backingStore/></backingStore>
<target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><driver name='qemu' type='raw'/><source file='/var/lib/libvirt/images/neo-iso/debian-13.iso'/><target dev='sda' bus='sata'/><readonly/></disk>
<filesystem type='mount' accessmode='passthrough'><driver type='virtiofs'/><source dir='/mnt/neo/media/shared'/><target dir='media'/></filesystem>
</devices></domain>`;

const XML_HAOS = `<domain type='kvm'><name>haos</name><uuid>2</uuid><memory>1</memory><vcpu>1</vcpu><devices>
<disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/var/lib/libvirt/images/neo-vms/haos-disk0.qcow2'/><target dev='vda' bus='virtio'/></disk>
<disk type='file' device='cdrom'><target dev='sda' bus='sata'/><readonly/></disk>
</devices></domain>`;

const POOLS: PoolInfo[] = [
	{
		name: "neo-vms",
		path: "/var/lib/libvirt/images/neo-vms",
		active: true,
		capacityBytes: 1,
		allocationBytes: 1,
		availableBytes: 1,
	},
	{
		name: "neo-iso",
		path: "/var/lib/libvirt/images/neo-iso",
		active: true,
		capacityBytes: 1,
		allocationBytes: 1,
		availableBytes: 1,
	},
];

function deps(over: Partial<OwnerDeps> = {}): OwnerDeps & { errors: string[] } {
	const errors: string[] = [];
	return {
		errors,
		docker: { containers: async () => CONTAINERS },
		dockerRoot: "/var/lib/docker",
		stacks: {
			list: async () =>
				[
					{ name: "gluetun", lastDeploy: { rev: 1 } },
					{ name: "paperless", lastDeploy: { rev: 2 } },
					{ name: "media", lastDeploy: null },
				] as never,
			get: async (name: string) =>
				({ projectDir: `/srv/stacks/${name}` }) as never,
			composeGet: async (name: string) =>
				({ text: name === "media" ? COMPOSE_MEDIA : "services: {}" }) as never,
		},
		stacksRoot: "/srv/stacks",
		vm: {
			list: async () => [{ name: "dev-debian-01" }, { name: "haos" }] as never,
			dumpXml: async (name: string) =>
				name === "haos" ? XML_HAOS : XML_DEBIAN,
			pools: async () => POOLS,
		},
		neo: {
			dataDir: "/var/lib/neo",
			backupCache: "/var/lib/neo/restic-cache",
			notesDir: "/var/lib/neo/notes",
			nasMounts: async () => ["/mnt/neo/media"],
		},
		onError: (what: string) => errors.push(what),
		...over,
	};
}

const sources = async (over: Partial<OwnerDeps> = {}): Promise<OwnerSources> =>
	collectOwnerSources(deps(over));

const kinds = (list: { kind: string }[] | undefined) =>
	(list ?? []).map((o) => o.kind);

describe("containers (docker inspect)", () => {
	test("a bind mount of the gluetun downloads folder: the container, its stack, service, where it sees it and whether it may write", async () => {
		const owners = ownersFor(
			["/srv/stacks/gluetun/downloads"],
			await sources(),
		);
		const list = owners["/srv/stacks/gluetun/downloads"] ?? [];
		expect(list).toContainEqual({
			kind: "container",
			stack: "gluetun",
			service: "jdownloader",
			container: "gluetun-jdownloader-1",
			target: "/output",
			rw: true,
			link: "/docker/gluetun/storage",
		});
		expect(list).toContainEqual({
			kind: "container",
			stack: "gluetun",
			service: "gluetun",
			container: "gluetun-gluetun-1",
			target: "/downloads",
			rw: false,
			link: "/docker/gluetun/storage",
		});
	});

	test("several owners on one path, the closest first: the containers, then the stack's folder as neod's own area", async () => {
		const owners = ownersFor(
			["/srv/stacks/gluetun/downloads"],
			await sources(),
		);
		const list = owners["/srv/stacks/gluetun/downloads"] ?? [];
		expect(kinds(list)).toEqual(["container", "container", "neo"]);
		expect(list[2]).toMatchObject({
			kind: "neo",
			stack: "gluetun",
			area: "Stack folder",
			link: "/docker/gluetun",
		});
	});

	test("a folder inside a bind mount shows that mount, a sibling folder and a longer name do not", async () => {
		const s = await sources();
		const owners = ownersFor(
			[
				"/srv/stacks/gluetun/downloads/movies/2026",
				"/srv/stacks/gluetun/downloads2",
				"/srv/stacks/gluetun/other",
			],
			s,
		);
		expect(
			(owners["/srv/stacks/gluetun/downloads/movies/2026"] ?? [])
				.filter((o) => o.kind === "container")
				.map((o) => o.container),
		).toEqual(["gluetun-gluetun-1", "gluetun-jdownloader-1"].sort());
		expect(kinds(owners["/srv/stacks/gluetun/downloads2"])).toEqual(["neo"]);
		expect(kinds(owners["/srv/stacks/gluetun/other"])).toEqual(["neo"]);
	});

	test("a named volume is its folder under the Docker root; a stopped container counts", async () => {
		const owners = ownersFor(
			[
				"/var/lib/docker/volumes/paperless_pgdata",
				"/var/lib/docker/volumes/paperless_pgdata/_data/base",
			],
			await sources(),
		);
		const own = owners["/var/lib/docker/volumes/paperless_pgdata"] ?? [];
		expect(own[0]).toEqual({
			kind: "container",
			stack: "paperless",
			service: "db",
			container: "paperless-db-1",
			target: "/var/lib/postgresql/data",
			rw: true,
			link: "/docker/paperless/storage",
		});
		expect(own[1]).toMatchObject({
			kind: "neo",
			area: "Docker images, volumes and build cache",
		});
		expect(
			owners["/var/lib/docker/volumes/paperless_pgdata/_data/base"]?.[0],
		).toMatchObject({ container: "paperless-db-1" });
	});

	test("a container without a compose project is a loose container with no stack and a link to Docker", async () => {
		const owners = ownersFor(["/mnt/neo/media/incoming/x"], await sources());
		const own = (owners["/mnt/neo/media/incoming/x"] ?? []).find(
			(o) => o.kind === "container",
		);
		expect(own).toEqual({
			kind: "container",
			container: "scratch",
			target: "/in",
			rw: true,
			link: "/docker",
		});
		expect(own).not.toHaveProperty("stack");
		expect(own).not.toHaveProperty("service");
	});

	test("a container of a compose project that is not one of neod's stacks links to the containers list, not to a stack page that does not exist (review m-9)", async () => {
		const s = await sources({
			docker: {
				containers: async () => [
					container({
						name: "handmade-web-1",
						project: "handmade",
						service: "web",
						mounts: [
							{
								type: "bind",
								source: "/data/handmade",
								target: "/data",
								rw: true,
								volume: null,
							},
						],
					}),
				],
			},
		});
		expect(ownersFor(["/data/handmade"], s)["/data/handmade"]).toEqual([
			{
				kind: "container",
				stack: "handmade",
				service: "web",
				container: "handmade-web-1",
				target: "/data",
				rw: true,
				link: "/docker/containers",
			},
		]);
	});

	test("without the list of stacks no container is linked to a stack page", async () => {
		const s = await sources({ stacks: undefined });
		const own = (
			ownersFor(["/srv/stacks/gluetun/downloads"], s)[
				"/srv/stacks/gluetun/downloads"
			] ?? []
		).filter((o) => o.kind === "container");
		expect(own.length).toBeGreaterThan(0);
		for (const o of own) expect(o.link).toBe("/docker/containers");
	});

	test("names go into the links percent-encoded (a machine called `a b#1`)", async () => {
		const s = await sources({
			vm: {
				list: async () => [{ name: "a b#1" }] as never,
				dumpXml: async () =>
					"<domain type='kvm'><name>a b#1</name><uuid>1</uuid><memory>1</memory><vcpu>1</vcpu><devices><disk type='file' device='disk'><driver name='qemu' type='qcow2'/><source file='/images/a.qcow2'/><target dev='vda' bus='virtio'/></disk></devices></domain>",
				pools: async () => [],
			},
		});
		expect(
			ownersFor(["/images/a.qcow2"], s)["/images/a.qcow2"]?.[0],
		).toMatchObject({
			kind: "machine",
			machine: "a b#1",
			link: "/machines/a%20b%231",
		});
	});

	test("a bind of the host's root is never an owner", async () => {
		const s = await sources();
		expect(s.entries.some((e) => e.path === "/" || e.path === "")).toBe(false);
		expect(kinds(ownersFor(["/etc"], s)["/etc"])).toEqual([]);
	});

	test("the Docker root is neod's own area, and a docker without mounts (an old driver) adds nothing", async () => {
		const s = await sources({
			docker: {
				containers: async () => [container({ name: "old", mounts: undefined })],
			},
		});
		expect(
			ownersFor(["/var/lib/docker/overlay2/abc"], s)[
				"/var/lib/docker/overlay2/abc"
			],
		).toEqual([
			{
				kind: "neo",
				area: "Docker images, volumes and build cache",
				link: "/docker",
			},
		]);
	});

	test("Docker's images are Docker's at their own path, on a data disk, and as an old copy", async () => {
		const paths = [
			"/var/lib/containerd",
			"/srv/disks/disk1/neod/docker/containerd",
			"/var/lib/containerd.neo-old",
		];
		const found = ownersFor(
			paths.map((path) => `${path}/io.containerd.snapshotter.v1.overlayfs`),
			await sources({ dockerStores: () => paths }),
		);
		expect(Object.values(found)).toEqual(
			paths.map(() => [
				{
					kind: "neo",
					area: "Docker images and build cache",
					link: "/docker",
				},
			]),
		);
	});
});

describe("stacks that were never deployed", () => {
	test("the binds of their compose file, relative paths against the stack folder, as planned owners", async () => {
		const owners = ownersFor(
			[
				"/srv/stacks/media/data",
				"/mnt/neo/media/library/film",
				"/srv/stacks/shared",
			],
			await sources(),
		);
		expect(owners["/srv/stacks/media/data"]?.[0]).toEqual({
			kind: "stack",
			stack: "media",
			service: "indexer",
			target: "/data",
			rw: true,
			planned: true,
			link: "/docker/media/storage",
		});
		expect(owners["/mnt/neo/media/library/film"]).toContainEqual({
			kind: "stack",
			stack: "media",
			service: "indexer",
			target: "/library",
			rw: false,
			planned: true,
			link: "/docker/media/storage",
		});
		expect(owners["/srv/stacks/shared"]).toContainEqual({
			kind: "stack",
			stack: "media",
			service: "web",
			target: "/shared",
			rw: false,
			planned: true,
			link: "/docker/media/storage",
		});
	});

	test("a deployed stack's compose file is not read (its containers say what is mounted)", async () => {
		const read: string[] = [];
		const d = deps();
		d.stacks = {
			...(d.stacks as NonNullable<OwnerDeps["stacks"]>),
			composeGet: async (name: string) => {
				read.push(name);
				return { text: "services: {}" } as never;
			},
		};
		await collectOwnerSources(d);
		expect(read).toEqual(["media"]);
	});

	test("a compose file that does not parse, or a stack that cannot be read, is skipped and reported", async () => {
		const d = deps();
		d.stacks = {
			...(d.stacks as NonNullable<OwnerDeps["stacks"]>),
			composeGet: async () => ({ text: "services: [unclosed" }) as never,
		};
		const s = await collectOwnerSources(d);
		expect(s.entries.some((e) => e.owner.kind === "stack")).toBe(false);
		expect(d.errors).toContain("the compose file of media");
	});

	test("plannedBinds: short and long syntax, ro, named volumes and variables left out", () => {
		expect(plannedBinds(COMPOSE_MEDIA, "/srv/stacks/media")).toEqual([
			{
				service: "indexer",
				source: "/srv/stacks/media/data",
				target: "/data",
				rw: true,
			},
			{
				service: "indexer",
				source: "/mnt/neo/media/library",
				target: "/library",
				rw: false,
			},
			{
				service: "web",
				source: "/srv/stacks/shared",
				target: "/shared",
				rw: false,
			},
		]);
		expect(plannedBinds("services: {}", "/x")).toEqual([]);
		expect(plannedBinds("not: [yaml", "/x")).toBeNull();
		expect(plannedBinds("- a\n- b", "/x")).toEqual([]);
	});

	test("plannedBinds: a file of several documents", () => {
		const doc = (path: string) =>
			`services:\n  app:\n    volumes:\n      - ${path}:/data\n`;
		expect(
			plannedBinds(`${doc("/srv/a")}---\n${doc("/srv/b")}`, "/x")?.map(
				(b) => b.source,
			),
		).toEqual(["/srv/a", "/srv/b"]);
		expect(plannedBinds(`${doc("/srv/a")}---\nnot: [yaml`, "/x")).toBeNull();
		expect(plannedBinds("", "/x")).toEqual([]);
	});
});

describe("machines (libvirt)", () => {
	test("a disk file, its backing file, a CD image and a shared folder belong to their machine; an empty CD drive adds nothing", async () => {
		const owners = ownersFor(
			[
				"/var/lib/libvirt/images/neo-vms/dev-debian-01-disk0.qcow2",
				"/var/lib/libvirt/images/neo-vms/base-debian.qcow2",
				"/var/lib/libvirt/images/neo-iso/debian-13.iso",
				"/mnt/neo/media/shared/film.mkv",
				"/var/lib/libvirt/images/neo-vms/haos-disk0.qcow2",
			],
			await sources(),
		);
		const machine = (path: string) =>
			(owners[path] ?? []).find((o) => o.kind === "machine");
		expect(
			machine("/var/lib/libvirt/images/neo-vms/dev-debian-01-disk0.qcow2"),
		).toEqual({
			kind: "machine",
			machine: "dev-debian-01",
			target: "vda",
			link: "/machines/dev-debian-01",
		});
		expect(
			machine("/var/lib/libvirt/images/neo-vms/base-debian.qcow2"),
		).toMatchObject({ machine: "dev-debian-01" });
		expect(
			machine("/var/lib/libvirt/images/neo-iso/debian-13.iso"),
		).toMatchObject({ machine: "dev-debian-01", target: "sda" });
		expect(machine("/mnt/neo/media/shared/film.mkv")).toMatchObject({
			machine: "dev-debian-01",
			target: "media",
		});
		expect(
			machine("/var/lib/libvirt/images/neo-vms/haos-disk0.qcow2"),
		).toMatchObject({ machine: "haos" });
	});

	test("the folders of the machine pools are the machines' disk folders", async () => {
		const owners = ownersFor(
			[
				"/var/lib/libvirt/images/neo-vms",
				"/var/lib/libvirt/images/neo-vms/other.img",
			],
			await sources(),
		);
		expect(owners["/var/lib/libvirt/images/neo-vms"]).toContainEqual({
			kind: "machine-pool",
			area: "neo-vms",
			link: "/machines",
		});
		expect(kinds(owners["/var/lib/libvirt/images/neo-vms/other.img"])).toEqual([
			"machine-pool",
		]);
	});

	test("the disk of the original of a moved machine is owned by that machine, marked as kept", async () => {
		const owners = ownersFor(
			["/var/lib/libvirt/images/neo-vms/moved-vm-disk0.qcow2"],
			await sources({
				originals: () => [
					{
						name: "moved-vm",
						volumes: [{ pool: "neo-vms", volume: "moved-vm-disk0.qcow2" }],
					},
				],
			}),
		);
		expect(
			owners["/var/lib/libvirt/images/neo-vms/moved-vm-disk0.qcow2"]?.[0],
		).toEqual({
			kind: "machine",
			machine: "moved-vm",
			keptOriginal: true,
			link: "/machines/moved-vm",
		});
	});

	test("the real dumpxml fixtures parse (a UEFI machine with a TPM)", async () => {
		const s = await sources({
			vm: {
				list: async () => [{ name: "win11-desktop" }] as never,
				dumpXml: async () => fixture("dumpxml-win11-tpm.xml"),
				pools: async () => [],
			},
		});
		expect(
			s.entries.some(
				(e) =>
					e.owner.kind === "machine" && e.owner.machine === "win11-desktop",
			),
		).toBe(true);
	});
});

describe("neod's own folders", () => {
	test("the stack folders, neod's data, the backup cache, the notes folder, the NAS mount points, logs and the apt cache", async () => {
		const s = await sources();
		const one = (path: string) =>
			ownersFor([path], s)[path]?.map(({ kind, area, link }) => ({
				kind,
				area,
				link,
			}));
		expect(one("/var/lib/neo/restic-cache/x")).toEqual([
			{ kind: "neo", area: "Backup cache", link: "/backups" },
			{ kind: "neo", area: "neod's own data", link: "/maintenance" },
		]);
		expect(one("/var/lib/neo/notes/a")).toEqual([
			{ kind: "neo", area: "Notes", link: "/notes" },
			{ kind: "neo", area: "neod's own data", link: "/maintenance" },
		]);
		expect(one("/mnt/neo/media/x")?.[0]).toEqual({
			kind: "neo",
			area: "NAS share media",
			link: "/disk/nas",
		});
		expect(one("/var/log/journal")).toEqual([
			{ kind: "neo", area: "System logs and journal", link: "/maintenance" },
		]);
		expect(one("/var/cache/apt/archives")).toEqual([
			{ kind: "neo", area: "Package cache", link: "/maintenance" },
		]);
		expect(one("/srv/stacks/paperless")).toEqual([
			{ kind: "neo", area: "Stack folder", link: "/docker/paperless" },
		]);
	});

	test("a path nobody uses has no owners (an empty list, not a missing key)", async () => {
		expect(ownersFor(["/usr/lib"], await sources())).toEqual({
			"/usr/lib": [],
		});
	});
});

describe("a source that fails", () => {
	test("docker failing leaves the machines, the stacks and neod's areas, and is reported", async () => {
		const d = deps({
			docker: {
				containers: async () => {
					throw new Error("docker is not running");
				},
			},
		});
		const s = await collectOwnerSources(d);
		expect(d.errors).toEqual(["the containers"]);
		expect(s.entries.some((e) => e.owner.kind === "container")).toBe(false);
		expect(s.entries.some((e) => e.owner.kind === "machine")).toBe(true);
		expect(s.entries.some((e) => e.owner.kind === "neo")).toBe(true);
	});

	test("libvirt failing leaves the containers", async () => {
		const d = deps({
			vm: {
				list: async () => {
					throw new Error("libvirt is down");
				},
				dumpXml: async () => "",
				pools: async () => {
					throw new Error("no pools");
				},
			},
		});
		const s = await collectOwnerSources(d);
		expect(d.errors).toEqual(["the machines", "the machine pools"]);
		expect(s.entries.some((e) => e.owner.kind === "container")).toBe(true);
	});

	test("one machine whose XML cannot be read is skipped, the others stay", async () => {
		const d = deps();
		d.vm = {
			list: async () =>
				[{ name: "dev-debian-01" }, { name: "broken" }] as never,
			dumpXml: async (name: string) => {
				if (name === "broken") throw new Error("cannot dump");
				return XML_DEBIAN;
			},
			pools: async () => [],
		};
		const s = await collectOwnerSources(d);
		expect(d.errors).toEqual(["the definition of broken"]);
		expect(s.entries.some((e) => e.owner.machine === "dev-debian-01")).toBe(
			true,
		);
	});

	test("without docker, machines or stacks (a host that lacks them) only neod's areas are there", async () => {
		const s = await collectOwnerSources({
			dockerRoot: "/var/lib/docker",
			stacksRoot: "/srv/stacks",
			neo: { dataDir: "/var/lib/neo", nasMounts: async () => [] },
			onError: () => {},
		});
		expect(new Set(s.entries.map((e) => e.owner.kind))).toEqual(
			new Set(["neo"]),
		);
	});
});

describe("DiskOwners", () => {
	test("gathers once for calls within the cache time, again after it, and shares a gathering that is under way", async () => {
		let now = 1_000;
		let gathered = 0;
		const d = deps({
			docker: {
				containers: async () => {
					gathered += 1;
					await new Promise((r) => setTimeout(r, 10));
					return CONTAINERS;
				},
			},
		});
		const owners = new DiskOwners(d, () => now, 15_000);
		const [a, b] = await Promise.all([
			owners.of(["/srv/stacks/gluetun/downloads"]),
			owners.of(["/srv/stacks/gluetun/config"]),
		]);
		expect(gathered).toBe(1);
		expect(kinds(a["/srv/stacks/gluetun/downloads"])).toContain("container");
		expect(kinds(b["/srv/stacks/gluetun/config"])).toContain("container");
		now += 14_000;
		await owners.of(["/etc"]);
		expect(gathered).toBe(1);
		now += 2_000;
		await owners.of(["/etc"]);
		expect(gathered).toBe(2);
	});

	test("a source that fails is skipped in the lookup too, the others still answer", async () => {
		let calls = 0;
		const d = deps({
			docker: {
				containers: async () => {
					calls += 1;
					return CONTAINERS;
				},
			},
		});
		const owners = new DiskOwners(
			{
				...d,
				stacks: {
					list: async () => {
						throw new Error("boom");
					},
					get: async () => null,
					composeGet: async () => ({ text: "" }),
				},
			},
			() => 1,
		);
		// each source is guarded, so the lookup still answers (without the stacks)
		const out = await owners.of(["/srv/stacks/gluetun/downloads"]);
		expect(kinds(out["/srv/stacks/gluetun/downloads"])).toContain("container");
		expect(calls).toBe(1);
	});
});

describe("ownersFor", () => {
	test("the owners of a path with a trailing slash are those of the path, and the answer is keyed by what was asked", () => {
		const s: OwnerSources = {
			entries: [{ path: "/a", owner: { kind: "neo", area: "A", link: "/a" } }],
		};
		expect(ownersFor(["/a/", "/a/b"], s)).toEqual({
			"/a/": [{ kind: "neo", area: "A", link: "/a" }],
			"/a/b": [{ kind: "neo", area: "A", link: "/a" }],
		});
	});

	test("at most 8 owners are listed for a path, the closest first", () => {
		const s: OwnerSources = {
			entries: Array.from({ length: 12 }, (_, i) => ({
				path: `/a${"/b".repeat(i)}`,
				owner: { kind: "neo" as const, area: `n${i}`, link: "/x" },
			})),
		};
		const owners = ownersFor([`/a${"/b".repeat(11)}/c`], s);
		const list = Object.values(owners)[0] ?? [];
		expect(list).toHaveLength(8);
		expect(list[0]?.area).toBe("n11");
	});
});

describe("machines on another box", () => {
	test("their disks are on that box: they own nothing on this server's file systems", async () => {
		const asked: string[] = [];
		const s = await sources({
			vm: {
				list: async () =>
					[
						{ name: "haos", box: "local" },
						{ name: "on-box-two", box: "box-00000b02" },
					] as never,
				dumpXml: async (name: string) => {
					asked.push(name);
					return XML_HAOS.replace(
						"neo-vms/haos-disk0",
						`neo-vms/${name}-disk0`,
					);
				},
				pools: async () => POOLS,
			},
		});
		expect(asked).toEqual(["haos"]);
		expect(s.entries.some((e) => e.path.includes("on-box-two-disk0"))).toBe(
			false,
		);
	});
});

// (neod parses these inside the server process: a broken file must not hold it up)
test("the binds of a compose text with a mistake at every step are given up on at once", () => {
	const start = performance.now();
	expect(plannedBinds("o: } ".repeat(40_000), "/srv/stacks/a")).toBeNull();
	expect(performance.now() - start).toBeLessThan(4500);
});

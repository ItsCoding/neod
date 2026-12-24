import {
	createMockDocker,
	parseInspectContainers,
	parseVolumes,
	type VolumeRecord,
} from "@neo/host";
import { groupVolumePlaces, VolumePlace } from "@neo/shared";
import { describe, expect, test } from "vitest";
import {
	type VolumeShare,
	volumeFolder,
	volumePlaces,
} from "./volume-places.js";

// Which volumes Files lists, under whom, and what opens them (files/volumes). The records are read with the parsers of the
// real driver, from the shapes `docker volume inspect` and `docker inspect` print.

const DATA = (name: string) => `/var/lib/docker/volumes/${name}/_data`;

/** One volume as `docker volume inspect` prints it (`Options` is null for a plain one). */
function volume(
	name: string,
	over: {
		driver?: string;
		labels?: Record<string, string>;
		options?: Record<string, string>;
	} = {},
): VolumeRecord {
	return parseVolumes(
		JSON.stringify([
			{
				CreatedAt: "2026-12-01T10:00:00Z",
				Driver: over.driver ?? "local",
				Labels: over.labels ?? null,
				Mountpoint: DATA(name),
				Name: name,
				Options: over.options ?? null,
				Scope: "local",
			},
		]),
	)[0] as VolumeRecord;
}

interface Ctr {
	name: string;
	project?: string;
	service?: string;
	image?: string;
	running?: boolean;
	labels?: Record<string, string>;
	/** volume name, target, writable (default) */
	mounts?: [string, string, boolean?][];
}

/** Containers as `docker inspect` prints them: a named volume's `Source` is its `_data` folder, never its device. */
const containers = (...list: Ctr[]) =>
	list.flatMap((c) =>
		parseInspectContainers(
			JSON.stringify([
				{
					Id: c.name.padEnd(64, "0"),
					Name: `/${c.name}`,
					Config: {
						Image: c.image ?? "busybox:1.37",
						Labels: {
							...(c.project ? { "com.docker.compose.project": c.project } : {}),
							...(c.service ? { "com.docker.compose.service": c.service } : {}),
							...c.labels,
						},
					},
					State: {
						Status: c.running === false ? "exited" : "running",
						Running: c.running !== false,
					},
					Mounts: (c.mounts ?? []).map(([name, target, rw]) => ({
						Type: "volume",
						Name: name,
						Source: DATA(name),
						Destination: target,
						Driver: "local",
						RW: rw !== false,
					})),
				},
			]),
		),
	);

const SHARES: VolumeShare[] = [
	{ name: "media", export: "/volume1/media", reason: null },
	{ name: "nas", export: "/volume1/nas/", reason: "The NAS does not answer" },
];

const places = (
	volumes: VolumeRecord[],
	list: ReturnType<typeof containers> = [],
	stacks: string[] = [],
) =>
	volumePlaces({
		volumes,
		containers: list,
		isStackHere: (name) => stacks.includes(name),
		shares: SHARES,
	});

const project = (name: string) => ({ "com.docker.compose.project": name });
const nameless = { "com.docker.volume.anonymous": "" };
const RANDOM = "9f2c41d0a7b3".padEnd(64, "e");

const shape = (found: VolumePlace[]) =>
	groupVolumePlaces(found).map((g) => ({
		id: g.id,
		volumes: g.volumes.map((v) => v.label),
	}));

describe("who a volume belongs to", () => {
	test("its compose project while that has a container here", () => {
		const found = places(
			[volume("immich_pgdata", { labels: project("immich") })],
			containers({
				name: "immich_postgres",
				project: "immich",
				service: "database",
				mounts: [["immich_pgdata", "/var/lib/postgresql/data"]],
			}),
			["immich"],
		);
		expect(found[0]?.owner).toEqual({ kind: "stack", name: "immich" });
		expect(found[0]?.usedBy).toEqual([
			{
				container: "immich_postgres",
				target: "/var/lib/postgresql/data",
				running: true,
				database: false,
			},
		]);
	});

	test("a project neod does not manage is a project, not a stack", () => {
		const found = places(
			[volume("other_data", { labels: project("other") })],
			containers({ name: "other-web-1", project: "other" }),
		);
		expect(found[0]?.owner).toEqual({ kind: "project", name: "other" });
	});

	test("a stopped stack of neod keeps its volumes, though compose down left no container", () => {
		const found = places(
			[volume("web_data", { labels: project("web") })],
			[],
			["web"],
		);
		expect(found[0]).toMatchObject({
			owner: { kind: "stack", name: "web" },
			usedBy: [],
			idle: true,
		});
	});

	test("the label of a project that is gone means nothing: not used", () => {
		const found = places([volume("old_db", { labels: project("old") })]);
		expect(found[0]).toMatchObject({ owner: null, usedBy: [], idle: false });
		expect(shape(found)).toEqual([{ id: "unused", volumes: ["old_db"] }]);
	});

	test("an external volume belongs to the stack that mounts it, a running one first", () => {
		const found = places(
			[volume("shared")],
			containers(
				{
					name: "a-web-1",
					project: "a",
					running: false,
					mounts: [["shared", "/a"]],
				},
				{ name: "b-web-1", project: "b", mounts: [["shared", "/b"]] },
			),
			["a", "b"],
		);
		expect(found[0]?.owner).toEqual({ kind: "stack", name: "b" });
		// listed once, and both are named
		expect(found).toHaveLength(1);
		expect(found[0]?.usedBy.map((u) => u.container)).toEqual([
			"b-web-1",
			"a-web-1",
		]);
	});

	test("the project wins over a single container that mounts it too", () => {
		const found = places(
			[volume("shared")],
			containers(
				{ name: "alone", mounts: [["shared", "/x"]] },
				{
					name: "z-web-1",
					project: "z",
					running: false,
					mounts: [["shared", "/y"]],
				},
			),
		);
		expect(found[0]?.owner).toEqual({ kind: "project", name: "z" });
	});

	test("a single container owns what only it mounts, stopped too", () => {
		const found = places(
			[volume("portainer_data")],
			containers({
				name: "portainer",
				running: false,
				mounts: [["portainer_data", "/data"]],
			}),
		);
		expect(found[0]?.owner).toEqual({ kind: "container", name: "portainer" });
		expect(shape(found)).toEqual([
			{ id: "container:portainer", volumes: ["portainer_data"] },
		]);
	});

	test.each([
		["dev.neo.volume-browser"],
		["dev.neo.backup"],
		["dev.neo.job"],
		["dev.neo.backup.mkdir"],
		["dev.neo.media"],
		["dev.neo.icloud"],
		["dev.neo.takeout"],
	])("neod's own helper (%s) is not a user", (label) => {
		const found = places(
			[volume("loose")],
			containers({
				name: "neo-volread-a1b2c3",
				labels: { [label]: "1" },
				mounts: [["loose", "/v", false]],
			}),
		);
		expect(found[0]).toMatchObject({ owner: null, usedBy: [] });
	});

	test("groups: stacks and projects by name, then containers, then not used", () => {
		const found = places(
			[
				volume("free"),
				volume("zeta_b", { labels: project("zeta") }),
				volume("zeta_a", { labels: project("zeta") }),
				volume("alpha_x", { labels: project("alpha") }),
				volume("solo"),
			],
			containers(
				{ name: "alpha-1", project: "alpha" },
				{ name: "aaa", mounts: [["solo", "/s"]] },
			),
			["zeta"],
		);
		expect(shape(found)).toEqual([
			{ id: "project:alpha", volumes: ["alpha_x"] },
			{ id: "stack:zeta", volumes: ["zeta_a", "zeta_b"] },
			{ id: "container:aaa", volumes: ["solo"] },
			{ id: "unused", volumes: ["free"] },
		]);
		expect(groupVolumePlaces(found).at(-1)?.name).toBe("Not used");
	});
});

describe("a database that writes", () => {
	const flag = (ctr: Partial<Ctr>, rw = true) =>
		places(
			[volume("d")],
			containers({
				name: "db",
				image: "tensorchord/pgvecto-rs:pg14-v0.2.0",
				mounts: [["d", "/var/lib/postgresql/data", rw]],
				...ctr,
			}),
		)[0]?.database;

	test("a running database container that may write", () => {
		expect(flag({})).toBe(true);
		for (const image of [
			"postgres:16-alpine",
			"mariadb:11.4",
			"mysql:8",
			"mongo:7",
			"redis:7-alpine",
		])
			expect(flag({ image }), image).toBe(true);
	});

	test("not when it is stopped, mounts read only, or is another program", () => {
		expect(flag({ running: false })).toBe(false);
		expect(flag({}, false)).toBe(false);
		expect(flag({ image: "nginx:1.27" })).toBe(false);
	});
});

describe("a volume without a name", () => {
	test("is told by its service and path, by the label or by the 64 hex digits", () => {
		for (const [name, labels] of [
			["pretty-random", nameless],
			[RANDOM, {}],
		] as const) {
			const found = places(
				[volume(name, { labels })],
				containers({
					name: "immich_server",
					project: "immich",
					service: "immich-server",
					mounts: [[name, "/data"]],
				}),
				["immich"],
			);
			expect(found[0]).toMatchObject({
				unnamed: true,
				label: "immich-server · /data",
			});
		}
	});

	test("of a single container by the container's name; used by nothing it is unnamed, with the day it was made", () => {
		const [one] = places(
			[volume(RANDOM, { labels: nameless })],
			containers({ name: "mosquitto", mounts: [[RANDOM, "/mosquitto/log"]] }),
		);
		expect(one?.label).toBe("mosquitto · /mosquitto/log");
		const [free] = places([volume(RANDOM, { labels: nameless })]);
		expect(free).toMatchObject({
			unnamed: true,
			label: "Unnamed volume",
			createdAt: Date.parse("2026-12-01T10:00:00Z"),
		});
	});

	test("two copies of one service are told apart by their containers", () => {
		const other = "c07e8815be19".padEnd(64, "a");
		const found = places(
			[volume(RANDOM), volume(other)],
			containers(
				{
					name: "w-web-1",
					project: "w",
					service: "web",
					mounts: [[RANDOM, "/d"]],
				},
				{
					name: "w-web-2",
					project: "w",
					service: "web",
					mounts: [[other, "/d"]],
				},
			),
		);
		expect(found.map((v) => v.label).sort()).toEqual([
			"w-web-1 · /d",
			"w-web-2 · /d",
		]);
	});

	test("the random name is in no label; a named volume keeps its name", () => {
		const found = places(
			[volume(RANDOM), volume("kept", { labels: {} })],
			containers({ name: "c", mounts: [[RANDOM, "/x"]] }),
		);
		for (const v of found) expect(v.label).not.toContain(RANDOM.slice(0, 12));
		expect(found.find((v) => v.name === "kept")).toMatchObject({
			unnamed: false,
			label: "kept",
		});
	});
});

const bind = (device: string, over: Record<string, string> = {}) =>
	volume("b", { options: { type: "none", o: "bind", device, ...over } });
const nas = (
	share: string,
	device: string,
	extra: Record<string, string> = {},
) =>
	volume("n", {
		labels: { "dev.neo.managed": "1", "dev.neo.nas": share },
		options: {
			type: "nfs",
			o: "addr=192.168.1.10,nfsvers=3",
			device,
			...extra,
		},
	});
const UNMANAGED =
	"This volume is on a network share neod does not manage. Open it in Docker › Volumes.";
const ODD =
	"This volume is not an ordinary folder of Docker. Open it in Docker › Volumes.";

describe("what opens a volume", () => {
	const folderOf = (record: VolumeRecord) => volumeFolder(record, SHARES);

	test("an ordinary volume is read by the volume browser", () => {
		for (const record of [
			volume("a"),
			// a size limit changes no place
			volume("a", { options: { size: "1g" } }),
		])
			expect(folderOf(record)).toEqual({
				folder: null,
				folderKind: null,
				closed: null,
			});
	});

	test("a NAS volume of a known share is that folder of the share", () => {
		expect(folderOf(nas("media", ":/volume1/media/Films/old"))).toEqual({
			folder: "/mnt/neo/media/Films/old",
			folderKind: "nas",
			closed: null,
		});
		expect(folderOf(nas("media", ":/volume1/media")).folder).toBe(
			"/mnt/neo/media",
		);
	});

	test("a share that is down: the folder is known, and says why it is not opened", () => {
		expect(folderOf(nas("nas", ":/volume1/nas/x"))).toEqual({
			folder: "/mnt/neo/nas/x",
			folderKind: "nas",
			closed: "The NAS does not answer",
		});
	});

	test.each([
		["an unknown share", nas("gone", ":/volume1/gone/x")],
		["another export than the share's", nas("media", ":/volume1/other/x")],
		["an export that only starts alike", nas("media", ":/volume1/media2/x")],
		["a subfolder with ..", nas("media", ":/volume1/media/a/../../x")],
		["a bind that carries the label", nas("media", "/etc", { o: "bind" })],
		[
			"a hand made NFS volume",
			volume("h", {
				options: { type: "nfs", o: "addr=192.168.1.9", device: ":/tank" },
			}),
		],
		[
			"a CIFS volume",
			volume("h", {
				options: {
					type: "cifs",
					o: "username=user,password=hunter2-secret",
					device: "//192.168.1.9/share",
				},
			}),
		],
	])("%s is listed and not opened", (_what, record) => {
		expect(folderOf(record)).toEqual({
			folder: null,
			folderKind: null,
			closed: UNMANAGED,
		});
	});

	test("a bind of a folder of the server is that folder", () => {
		for (const record of [
			bind("/srv/data/films"),
			bind("/srv/data//films/"),
			volume("b", { options: { o: "rw,rbind", device: "/srv/data/films" } }),
			volume("b", { options: { type: "bind", device: "/srv/data/films" } }),
		])
			expect(folderOf(record)).toEqual({
				folder: "/srv/data/films",
				folderKind: "host",
				closed: null,
			});
	});

	test("a bind whose device cannot be opened as written is not opened; its folder still counts where it is known", () => {
		expect(folderOf(bind("data/films"))).toEqual({
			folder: null,
			folderKind: null,
			closed: ODD,
		});
		expect(folderOf(bind("/srv/a/../b"))).toEqual({
			folder: "/srv/b",
			folderKind: "host",
			closed: ODD,
		});
	});

	test("other mounts and other drivers are never read from Files", () => {
		for (const record of [
			volume("o", {
				options: {
					type: "overlay",
					o: "lowerdir=/etc:/root",
					device: "overlay",
				},
			}),
			volume("o", { options: { type: "ext4", device: "/dev/sda1" } }),
			volume("o", { options: { type: "tmpfs", device: "tmpfs" } }),
			volume("o", { options: { device: "/etc" } }),
		])
			expect(folderOf(record).closed, JSON.stringify(record.options)).toBe(ODD);
		expect(folderOf(volume("p", { driver: "rclone" })).closed).toBe(
			"This volume belongs to another volume driver. Open it in Docker › Volumes.",
		);
	});

	test("the answer holds no option value, and fits the schema the browser gets", () => {
		const found = places([
			volume("cifs", {
				options: {
					type: "cifs",
					o: "username=user,password=hunter2-secret,addr=192.168.1.9",
					device: "//192.168.1.9/share",
				},
			}),
			nas("nas", ":/volume1/nas/x"),
			bind("data/films"),
		]);
		const said = JSON.stringify(found);
		for (const value of ["hunter2", "password", "192.168.1.9", "data/films"])
			expect(said).not.toContain(value);
		for (const v of found) expect(VolumePlace.strict().parse(v)).toEqual(v);
		// what is not opened has no folder to open
		for (const v of found) expect(v.folder === null || !v.closed).toBe(true);
		expect(found.find((v) => v.name === "n")).toMatchObject({
			folder: null,
			folderKind: "nas",
			closed: "The NAS does not answer",
		});
	});

	test("a volume the mock driver made reads the same way", async () => {
		const docker = createMockDocker();
		await docker.createVolume({
			name: "made",
			driver: "local",
			options: { type: "none", o: "bind", device: "/srv/made" },
			labels: {},
		});
		const record = (await docker.volumes()).find((v) => v.name === "made");
		expect(record && folderOf(record).folder).toBe("/srv/made");
	});
});

describe("a volume Files cannot name", () => {
	const LONG = "a".repeat(129);

	test("says why it is not opened, where the volume browser would refuse its name", () => {
		const [found] = places([volume(LONG)]);
		expect(found?.closed).toBe(
			"Its name is too long for Files to open. Docker › Volumes can delete it.",
		);
		expect(places([volume("a".repeat(128))])[0]?.closed).toBeNull();
	});

	test("a folder under such a name is still opened as that folder", () => {
		const [found] = places([
			volume(LONG, {
				options: { type: "none", o: "bind", device: "/srv/long" },
			}),
		]);
		expect(found).toMatchObject({ folder: "/srv/long", closed: null });
	});
});

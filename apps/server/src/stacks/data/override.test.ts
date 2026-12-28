import { StackDataId, stackDataId, stackDataPath } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { buildOverride, type OverrideInput } from "../override.js";
import { folderVolumeKey, type PlacedData, placeData } from "./override.js";

/** The tags `!reset` and `!override` are for Compose. */
const QUIET = { logLevel: "error" } as const;
const VOL = stackDataId("volume", "db");
const DIR = stackDataId("folder", "data");
const placed = (over: Partial<PlacedData> = {}): PlacedData => ({
	id: VOL,
	kind: "volume",
	key: "db",
	uses: [{ service: "web", target: "/db", readOnly: false }],
	volume: "demo_db.00000000.disk1.1",
	path: stackDataPath("disk1", "demo", `${VOL}.1`),
	...over,
});
const folder = (over: Partial<PlacedData> = {}) =>
	placed({
		id: DIR,
		kind: "folder",
		key: "data",
		uses: [{ service: "web", target: "/data", readOnly: true }],
		volume: "demo_data.11111111.disk1.1",
		path: stackDataPath("disk1", "demo", `${DIR}.1`),
		...over,
	});

const input = (model: OverrideInput["model"]): OverrideInput => ({
	model,
	stackId: "aaaaaaaaaaaa",
	stackName: "demo",
	published: [],
	direct: null,
	lanIp: "192.168.1.2",
	lanAccess: false,
	ipFor: () => "",
	subnetFor: () => "",
	restartPolicy: "compose",
	limits: { web: { cpus: 1.5, memoryMiB: null } },
	mounts: [
		{
			service: "web",
			kind: "volume",
			source: "extra",
			target: "/extra",
			readOnly: false,
		},
	],
	pins: {},
});

describe("placed data in the override", () => {
	it("a volume keeps its name in the compose file and is bound to the folder on the disk", () => {
		const { yaml } = buildOverride({
			...input({ services: { web: {} }, volumes: { db: { name: "demo_db" } } }),
			data: [placed()],
		});
		expect(parse(yaml, QUIET).volumes).toEqual({
			extra: {},
			db: {
				name: "demo_db.00000000.disk1.1",
				driver: "local",
				driver_opts: {
					type: "none",
					o: "bind",
					device: `/srv/disks/disk1/neod/apps/demo/${VOL}.1`,
				},
			},
		});
	});

	it("a folder becomes such a volume at the same place in the container, never filled from the image", () => {
		const { yaml } = buildOverride({
			...input({ services: { web: {} } }),
			data: [folder()],
		});
		const doc = parse(yaml, QUIET);
		expect(doc.services.web.volumes).toEqual([
			expect.objectContaining({ source: "extra" }),
			{
				type: "volume",
				source: folderVolumeKey(DIR),
				target: "/data",
				read_only: true,
				volume: { nocopy: true },
			},
		]);
		expect(doc.volumes[folderVolumeKey(DIR)].driver_opts.device).toBe(
			folder().path,
		);
	});

	it("on the system disk it is a volume of Docker's own, with no device", () => {
		const doc = parse(
			placeData("services:\n  web: {}\n", [placed({ path: null })]),
		);
		expect(doc.volumes.db).toEqual({
			name: "demo_db.00000000.disk1.1",
			driver: "local",
		});
	});

	it("puts a later place over an earlier one and leaves the rest as it is, tags too", () => {
		const { yaml } = buildOverride({
			...input({ services: { web: {} } }),
			data: [placed(), folder()],
		});
		const again = placeData(yaml, [
			folder({ volume: "demo_data.11111111.system.2", path: null }),
		]);
		expect(again).toContain("ports: !reset []");
		expect(again).toContain('cpus: "1.5"');
		const doc = parse(again, QUIET);
		expect(doc.volumes.db).toEqual(parse(yaml, QUIET).volumes.db);
		expect(doc.volumes[folderVolumeKey(DIR)]).toEqual({
			name: "demo_data.11111111.system.2",
			driver: "local",
		});
		expect(
			doc.services.web.volumes.filter(
				(v: { target: string }) => v.target === "/data",
			),
		).toHaveLength(1);
		expect(placeData(again, [])).toBe(again);
	});

	it("a value of the compose file never becomes a device or an option", () => {
		const { yaml } = buildOverride({
			...input({
				services: { web: {} },
				volumes: {
					db: {
						name: "x",
						driver: "evil",
						driver_opts: { type: "ext4", o: "rw", device: "/dev/sda1" },
					},
				},
			}),
			data: [placed()],
		});
		expect(yaml).not.toMatch(/evil|ext4|sda1/);
		expect(parse(yaml, QUIET).volumes.db.driver_opts).toEqual({
			type: "none",
			o: "bind",
			device: placed().path,
		});
	});

	it("what is not a row of neod's own shape is refused", () => {
		expect(StackDataId.safeParse(VOL).success).toBe(true);
		for (const bad of [
			placed({ path: "/etc" }),
			placed({ path: `${placed().path}/..` }),
			placed({ path: "/srv/disks/disk1" }),
			placed({ volume: "a b" }),
		])
			expect(() => placeData("services: {}\n", [bad])).toThrow();
	});
});

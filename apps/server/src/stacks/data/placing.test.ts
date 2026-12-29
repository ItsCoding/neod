import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stackDataId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { opId } from "../test-support.js";
import { dataPathsFor } from "./placing.js";
import { APP, APP_COMPOSE, type DataRig, dataRig, fill } from "./rig.js";

// What a deploy does about the place of an app's data.

const DATA = stackDataId("volume", "data");
const FILES = stackDataId("folder", "files");
const DB = "/var/lib/postgresql/data";
const at = (id: string, n = 1, slot = "disk1") =>
	`/srv/disks/${slot}/neod/apps/${APP}/${id}.${n}`;

let rig: DataRig;
afterEach(async () => {
	await rig?.dispose();
});
const rows = () => rig.moves.store.rows(rig.row().id);
const layout = () => rig.h.service.layoutOf(rig.row());
const save = async (text: string) => {
	const old = await rig.h.service.composeGet(APP);
	await rig.h.service.composeSave({
		name: APP,
		text,
		baseSha256: old.sha256,
		opId: opId(),
	} as never);
};

describe("the first deploy of an app with a data disk", () => {
	test("puts its volumes and its own folders there, as volumes bound to folders the helper made", async () => {
		rig = await dataRig({ place: "disk1" });
		expect([...rig.made].sort()).toEqual([at(DATA), at(FILES)].sort());
		const volume = await rig.mountOf("db", DB);
		expect(volume).toBe(rows().find((r) => r.item === DATA)?.volume);
		expect(await rig.mountOf("web", "/shared")).toBe(volume);
		const made = (await rig.docker.volumes()).find((v) => v.name === volume);
		expect(made).toMatchObject({
			driver: "local",
			options: { type: "none", o: "bind", device: at(DATA) },
		});
		// the volume the compose file names is never made
		expect((await rig.docker.volumes()).map((v) => v.name)).not.toContain(
			`${APP}_data`,
		);
		// what the owner wrote is what they read
		expect(readFileSync(layout().composeFile, "utf8")).toBe(APP_COMPOSE);
	});

	test("an app without a choice stays as it was: no row, nothing in the override", async () => {
		rig = await dataRig();
		expect(rows()).toEqual([]);
		expect(await rig.mountOf("db", DB)).toBe(`${APP}_data`);
		expect(JSON.stringify(rig.override())).not.toContain("neod-data");
		expect(rig.made.size).toBe(0);
	});

	test("a disk that is away: nothing is deployed, and no empty folder takes its place", async () => {
		rig = await dataRig({ place: "disk1", deploy: false });
		rig.disks.disk1.state = "missing";
		await expect(rig.deploy()).rejects.toThrow("not connected");
		expect(await rig.containers()).toEqual([]);
		expect(rows()).toEqual([]);
	});

	test("a folder an earlier app of that name left is not taken: the next number is", async () => {
		rig = await dataRig({ place: "disk1", deploy: false });
		rig.made.add(at(DATA));
		await rig.deploy();
		expect(rows().find((r) => r.item === DATA)?.path).toBe(at(DATA, 2));
	});
});

describe("later deploys", () => {
	test("keep the place, also when the file changes", async () => {
		rig = await dataRig({ place: "disk1" });
		const before = rows();
		await save(APP_COMPOSE.replace("nginx:1.27", "busybox:1.36"));
		await rig.deploy();
		expect(rows()).toEqual(before);
		expect(await rig.mountOf("db", DB)).toBe(
			before.find((r) => r.item === DATA)?.volume,
		);
	});

	test("data that comes later goes to the app's disk; data that is there on the system disk stays", async () => {
		rig = await dataRig();
		fill(rig, { [`${APP}_data`]: "rows" });
		mkdirSync(join(layout().projectDir, "files"), { recursive: true });
		writeFileSync(join(layout().projectDir, "files", "a"), "a");
		rig.moves.store.setPlace(rig.row().id, "disk1");
		await save(
			APP_COMPOSE.replace(
				"    image: busybox:1.36\n",
				"    image: busybox:1.36\n    volumes:\n      - extra:/extra\n",
			).replace("  data: {}\n", "  data: {}\n  extra: {}\n"),
		);
		await rig.deploy();
		// an empty place is never put in front of data
		expect(await rig.mountOf("db", DB)).toBe(`${APP}_data`);
		expect(await rig.mountOf("web", "/srv/files")).toBe(
			join(layout().projectDir, "files"),
		);
		const extra = stackDataId("volume", "extra");
		expect([...rig.made]).toEqual([at(extra)]);
		expect(await rig.mountOf("idle", "/extra")).toMatch(/\.disk1\.1$/);
	});

	test("a file that gives placed data another place is refused, and the app goes on as it is", async () => {
		rig = await dataRig({ place: "disk1" });
		const volume = await rig.mountOf("db", DB);
		for (const options of [
			"\n    driver_opts:\n      type: none\n      o: bind\n      device: /etc\n",
			"\n    external: true\n",
		]) {
			await save(APP_COMPOSE.replace("data: {}\n", `data:${options}`));
			await rig.docker.createVolume({
				name: "data",
				driver: "local",
				options: {},
				labels: {},
			});
			await expect(rig.deploy()).rejects.toThrow();
		}
		expect(await rig.mountOf("db", DB)).toBe(volume);
		expect(JSON.stringify(rig.override())).not.toContain('"/etc"');
	});
});

describe("a compose file that leads back to where the data was", () => {
	const web = (volumes: string) =>
		APP_COMPOSE.replace("      - ./files:/srv/files\n", volumes);
	const refused = async (text: string, why: RegExp) => {
		await save(text);
		// the owner has allowed what else the file asks for
		await expect(rig.deploy(undefined, true)).rejects.toThrow(why);
	};
	const moved = async () => {
		rig = await dataRig();
		mkdirSync(join(layout().projectDir, "files"), { recursive: true });
		writeFileSync(join(layout().projectDir, "files", "a.env"), "A=1");
		fill(rig, {
			[`${APP}_data`]: "rows",
			[join(layout().projectDir, "files")]: "pictures",
		});
		expect((await rig.move())?.state).toBe("succeeded");
	};

	test.each([
		["a folder in it", "      - ./files/2024:/srv/files\n"],
		["a file in it", "      - ./files/a.env:/a.env\n"],
		["the app's whole folder", "      - .:/app\n      - ./files:/srv/files\n"],
	])("%s is refused, and the app goes on", async (what, volumes) => {
		await moved();
		const before = await rig.mountOf("web", "/srv/files");
		await refused(
			web(volumes),
			// with ./files named beside it, that is what the file gave another place
			what === "the app's whole folder"
				? /The data of \.\/files lies on Disk 1/
				: /the data of \.\/files was moved away/,
		);
		expect(await rig.mountOf("web", "/srv/files")).toBe(before);
	});

	test("the sentence says the way on: another folder name", async () => {
		await moved();
		await refused(
			web("      - ./files/2024:/srv/files\n"),
			/or use a folder of another name/,
		);
	});

	test("an environment file in it is refused", async () => {
		await moved();
		await refused(
			APP_COMPOSE.replace(
				"    image: nginx:1.27\n",
				"    image: nginx:1.27\n    env_file: ./files/a.env\n",
			),
			/The data of \.\/files lies on Disk 1/,
		);
	});

	test("the app's whole folder alone, and an old volume in the place of the new one", async () => {
		await moved();
		await refused(
			web("      - .:/app\n"),
			/uses the app's whole folder, and the data of \.\/files was moved away/,
		);
		await refused(
			APP_COMPOSE.replaceAll("- data:", "- again:").replace(
				"  data: {}\n",
				`  again:\n    external: true\n    name: ${APP}_data\n`,
			),
			/is an old copy of data/,
		);
	});

	test("the old volume under another name beside it is refused", async () => {
		await moved();
		await refused(
			APP_COMPOSE.replace(
				"  data: {}\n",
				`  data: {}\n  again:\n    external: true\n    name: ${APP}_data\n`,
			).replace(
				"    image: busybox:1.36\n",
				"    image: busybox:1.36\n    volumes:\n      - again:/again\n",
			),
			/The data of data lies on Disk 1|is an old copy of data/,
		);
	});
});

describe("what a deploy waits for", () => {
	test("the disks of the data the file still names, and the one new data goes to", async () => {
		rig = await dataRig({ place: "disk1" });
		const { store } = rig.moves;
		const { id } = rig.row();
		expect(dataPathsFor(store, id, APP_COMPOSE).sort()).toEqual(
			[at(DATA), at(FILES), "/srv/disks/disk1/neod/apps"].sort(),
		);
		// a name in the text may be made of variables or come from another file: every place the app has counts
		for (const text of [
			"services:\n  web:\n    image: x\n",
			`services:\n  web:\n    image: x\n    volumes: ["\${WHERE}:/x"]\n`,
		])
			expect(dataPathsFor(store, id, text)).toEqual(
				expect.arrayContaining([at(DATA), at(FILES)]),
			);
		// an app without any data waits for no disk
		for (const row of store.rows(id)) store.drop(id, row.item);
		store.setPlace(id, "system");
		expect(
			dataPathsFor(store, id, "services: {}\nvolumes:\n  other: {}\n"),
		).toEqual([]);
	});
});

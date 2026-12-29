import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createMockDocker, type MockDocker } from "./docker.js";

// The mock treats volumes as Compose 5 and Docker do (`pkg/compose/reconcile.go`, `reconcileVolumes`).

let docker: MockDocker;
let dir = "";
beforeEach(() => {
	docker = createMockDocker();
	dir = mkdtempSync(join(tmpdir(), "neo-mock-volumes-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const HASH = "com.docker.compose.config-hash";
const up = async (volume: string, more: { createOnly?: boolean } = {}) => {
	const file = join(dir, "compose.yaml");
	writeFileSync(
		file,
		`services:\n  db:\n    image: busybox:1.36\n    volumes: ["data:/data"]\nvolumes:\n  data:\n${volume}`,
	);
	await docker.compose.up(
		{ name: "app", files: [file], directory: dir, envFiles: [] } as never,
		{
			pull: "never",
			build: false,
			wait: false,
			waitTimeoutS: 1,
			onLine: () => {},
			...more,
		},
	);
};
const down = () =>
	docker.compose.down(
		{
			name: "app",
			files: [join(dir, "compose.yaml")],
			directory: dir,
			envFiles: [],
		} as never,
		{ volumes: true, onLine: () => {} },
	);
const volume = async (name: string) =>
	(await docker.volumes()).find((v) => v.name === name);
const labels = {
	"com.docker.compose.project": "app",
	"com.docker.compose.volume": "data",
};
const DISK =
	"    name: app.disk1\n    driver: local\n    driver_opts: {type: none, o: bind, device: /srv/disks/disk1/x}\n";

describe("volumes and Compose", () => {
	it("a missing one is made as the file says, with the hash of it", async () => {
		await up(DISK);
		expect(await volume("app.disk1")).toMatchObject({
			options: { type: "none", o: "bind", device: "/srv/disks/disk1/x" },
			labels: { ...labels, [HASH]: expect.stringMatching(/^[0-9a-f]{64}$/) },
		});
	});

	it("after a rename the new one is made beside the old one, when that has a hash", async () => {
		await up("    name: app.old\n");
		await up(DISK);
		expect((await volume("app.disk1"))?.options.device).toBe(
			"/srv/disks/disk1/x",
		);
		expect(await volume("app.old")).toBeDefined();
	});

	it("one of the wanted name with no labels is used as it is", async () => {
		await docker.createVolume({
			name: "app.disk1",
			driver: "local",
			options: {},
			labels: {},
		});
		await up(DISK);
		expect(await volume("app.disk1")).toMatchObject({
			options: {},
			labels: {},
		});
	});

	it("one without a hash stands for the key whatever its name is: Docker then makes a plain, empty one by the new name", async () => {
		await docker.createVolume({
			name: "app.old",
			driver: "local",
			options: {},
			labels,
		});
		await up(DISK);
		expect(await volume("app.disk1")).toMatchObject({
			options: {},
			labels: {},
		});
	});

	it("one by the wanted name goes before any other, and without a hash it is taken as it is", async () => {
		const options = { type: "none", o: "bind", device: "/srv/disks/disk1/x" };
		for (const [name, o] of [
			["app.a", {}],
			["app.disk1", options],
		] as const)
			await docker.createVolume({ name, driver: "local", options: o, labels });
		await up(DISK);
		expect(await volume("app.disk1")).toMatchObject({ options, labels });
	});

	it("to make one that is there already changes nothing, and says nothing", async () => {
		await docker.createVolume({
			name: "x",
			driver: "local",
			options: {},
			labels: {},
		});
		await docker.createVolume({
			name: "x",
			driver: "local",
			options: { device: "/y" },
			labels: {},
		});
		expect((await volume("x"))?.options).toEqual({});
	});

	it("down with volumes takes only those with the label of the project", async () => {
		await docker.createVolume({
			name: "app.disk1",
			driver: "local",
			options: {},
			labels: {},
		});
		await up(DISK);
		await down();
		expect(await volume("app.disk1")).toBeDefined();
		await up("    name: app.own\n");
		await down();
		expect(await volume("app.own")).toBeUndefined();
	});
});

describe("how Compose replaces a container", () => {
	const app = async () =>
		(await docker.containers({ project: "app", all: true })).map(
			(c) => `${c.name} ${c.state}`,
		);
	const cutAfter = async (step: "create" | "remove" | "rename") => {
		await up("    name: app.old\n");
		const cut = new Promise<void>((done) => {
			docker.replacing.at = (now) => {
				if (now !== step) return Promise.resolve();
				done();
				return new Promise(() => {});
			};
		});
		void up(DISK);
		await cut;
		docker.replacing.at = null;
	};
	const ODD = /^[0-9a-f]{12}_app-db-1 /;

	it("the new one is made beside the old one under a name of its own, which it loses last", async () => {
		await cutAfter("create");
		expect(await app()).toEqual([
			"app-db-1 running",
			expect.stringMatching(ODD),
		]);
		await up(DISK);
		await up(DISK);
		await up("    name: app.old\n");
		expect(await app()).toEqual(["app-db-1 running"]);
	});

	it("cut before the old one was removed, the next up removes it and starts nothing; the one after it does", async () => {
		await cutAfter("create");
		await up(DISK);
		expect(await app()).toEqual([
			expect.stringMatching(/^[0-9a-f]{12}_app-db-1 created$/),
		]);
		await up(DISK);
		expect(await app()).toEqual([
			expect.stringMatching(/^[0-9a-f]{12}_app-db-1 running$/),
		]);
	});

	it("only what comes before the start: the one too many goes, nothing starts, and the next up starts the one that is left", async () => {
		await cutAfter("create");
		await up(DISK, { createOnly: true });
		expect(await app()).toEqual([
			expect.stringMatching(/^[0-9a-f]{12}_app-db-1 created$/),
		]);
		await up(DISK);
		expect(await app()).toEqual([
			expect.stringMatching(/^[0-9a-f]{12}_app-db-1 running$/),
		]);
	});

	it("only what comes before the start leaves one that was stopped as it is", async () => {
		await up(DISK);
		const [before] = await docker.containers({ project: "app", all: true });
		await docker.containerAction(before?.id ?? "", "stop");
		await up(DISK, { createOnly: true });
		const now = await docker.containers({ project: "app", all: true });
		expect(now.map((c) => `${c.id} ${c.state}`)).toEqual([
			`${before?.id} exited`,
		]);
	});

	it("cut before the new name, it is started and keeps the odd one", async () => {
		await cutAfter("remove");
		await up(DISK);
		expect(await app()).toEqual([
			expect.stringMatching(/^[0-9a-f]{12}_app-db-1 running$/),
		]);
	});
});

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost } from "@neo/host";
import {
	type DataDiskStatus,
	driveLayoutDigest,
	type FeatureId,
	type ListedDriveList,
} from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { disksCommand } from "./cli/disks.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { audit, neoUpdate, stackData } from "./db/schema.js";
import { RestartGate } from "./host-settings/gate.js";

// Data disks inside the real app on the mock host: setting one up and an update of neod wait for each other, and so does a
// restart of the server.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const SPARE = "ST4000VN006-3CW104-ZW60A1B2-4000787030016";
const BUSY = "A disk is being set up or formatted. Wait until that is done.";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	vi.unstubAllEnvs();
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(with_: { features?: FeatureId[] } = {}) {
	const root = mkdtempSync(join(tmpdir(), "neo-app-disks-"));
	cleanup.push(() => rmSync(root, { recursive: true, force: true }));
	// a stack job runs as its own unit would: it opens the database and the folders the environment names
	vi.stubEnv("NEO_HOST", "mock");
	vi.stubEnv("NEO_DB", join(root, "neo.db"));
	vi.stubEnv("NEO_SECRET_KEY", join(root, "secret.key"));
	vi.stubEnv("NEO_STACKS_ROOT", join(root, "stacks"));
	vi.stubEnv("NEO_STACKS_STATE", join(root, "state"));
	const db = openDb(join(root, "neo.db"));
	runMigrations(db);
	const auth = createAuth(db, { now: () => Date.now() });
	const features: FeatureId[] = with_.features ?? ["settings", "updates"];
	/** Added to the clock: what waits for a time is not waited for. */
	const time = { ahead: 0 };
	/** Set: the helper says the disk of disk1 is not there. */
	const disk = { away: false };
	const host = createHost(
		{ NEO_HOST: "mock" },
		{
			mockHelper: {
				usbStick: true,
				dataStepMs: 400,
				hwcheck: { durationMs: 20_000 },
			},
		},
	);
	/** Runs when the server reads the drives. */
	const hooks: { drives?: () => void } = {};
	const call = host.helper.call.bind(host.helper);
	host.helper.call = (async (op: never, args: never, opts: never) => {
		if (op === "disk.drives") hooks.drives?.();
		const answer = await call(op, args, opts);
		if (op !== "datadisk.status" || !disk.away) return answer;
		const status = answer as DataDiskStatus;
		return {
			...status,
			slots: status.slots.map((x) => ({
				...x,
				present: false,
				driveId: null,
				mounted: false,
				ours: false,
				markerDiskId: null,
			})),
		};
	}) as typeof host.helper.call;
	const restart = new RestartGate();
	const app = await createApp({
		db,
		auth,
		host,
		services: { restart },
		// the folders the jobs work in
		stacks: { projects: join(root, "stacks"), state: join(root, "state") },
		clock: () => Date.now() + time.ahead,
		// neod's own updates switched on, over folders of the test: nothing is ever installed
		neoUpdate: {
			enabled: true,
			dir: join(root, "updates"),
			folders: {
				releasesDir: join(root, "releases"),
				currentLink: join(root, "current"),
			},
			feed: () => undefined,
			keys: async () => [],
			keyInfo: async () => [],
			highest: async () => null,
		},
		dataKey: Buffer.alloc(32, 1),
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
	});
	await auth.setupWithToken(issueSetupToken(db, Date.now()), PASSWORD);
	const login = await app.inject({
		method: "POST",
		url: "/trpc/auth.login",
		headers: {
			origin: ORIGIN,
			"content-type": "application/json",
			cookie: knownDevice(auth),
		},
		payload: JSON.stringify({ password: PASSWORD }),
	});
	const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
	const csrf = login.json().result.data.csrfToken as string;
	const query = (path: string) =>
		app.inject({ method: "GET", url: `/trpc/${path}`, headers: { cookie } });
	const mutate = async (path: string, input: unknown) => {
		const session = auth.validate(cookie, "lan");
		if (!session) throw new Error("no session");
		await auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
		return app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(input),
		});
	};
	await app.ready();
	const erase = async () => {
		const drives = (await query("disk.drives")).json().result
			.data as ListedDriveList;
		const drive = drives.drives.find((d) => d.id === SPARE);
		if (!drive) throw new Error("no spare drive in the mock");
		const { key: _key, ...facts } = drive;
		return mutate("disk.data.attach", {
			mode: "erase",
			driveId: SPARE,
			expect: driveLayoutDigest(facts),
			name: "Archive",
			confirm: `erase ${drive.path.slice(5)}`,
		});
	};
	/** As the page does it for a disk that was one of neod's: with its files. */
	const keep = async () => {
		const drives = (await query("disk.drives")).json().result
			.data as ListedDriveList;
		const drive = drives.drives.find((d) => d.id === SPARE);
		if (!drive) throw new Error("no spare drive in the mock");
		const { key: _key, ...facts } = drive;
		return mutate("disk.data.attach", {
			mode: "keep",
			driveId: SPARE,
			expect: driveLayoutDigest(facts),
			name: "Archive",
			partition: drive.partitions[0]?.path,
			takeOver: true,
		});
	};
	/** `sudo neo disks forget disk1 --yes`. */
	const forget = () =>
		disksCommand(
			{ sub: "forget", slot: "disk1", yes: true },
			{
				db,
				helper: host.helper,
				vm: host.vm,
				docker: host.docker,
				stacksState: join(root, "state"),
				out: () => {},
				err: () => {},
				now: () => Date.now() + time.ahead,
				actor: "shell",
			},
		);
	return {
		app,
		db,
		query,
		mutate,
		erase,
		keep,
		forget,
		hooks,
		restart,
		time,
		disk,
	};
}

const messageOf = (answer: { json(): { error?: { message?: string } } }) =>
	answer.json().error?.message;

describe("data disks in the app", () => {
	test("while a disk is set up neod is neither rolled back nor restarted, and the server is not rebooted", async () => {
		const t = await setup();
		expect((await t.erase()).statusCode).toBe(200);
		const rollback = await t.mutate("neoUpdate.rollback", {
			confirm: "1.0.0",
			restoreDatabase: false,
		});
		expect(messageOf(rollback)).toBe(BUSY);
		expect(
			messageOf(await t.mutate("updates.apt.reboot", { confirm: "reboot" })),
		).toMatch(/^Connecting a data disk: Archive\. .*wait until it is over/);
		expect(
			messageOf(await t.mutate("host.name.set", { name: "neo-host-2" })),
		).toMatch(/neod has to restart for this/);
	}, 30_000);

	const check = {
		box: "local",
		parts: ["cpu"],
		disk: "quick",
		installPackages: true,
	};

	test("a hardware check and work on a drive wait for each other", async () => {
		const t = await setup();
		expect((await t.erase()).statusCode).toBe(200);
		expect(messageOf(await t.mutate("hwcheck.start", check))).toBe(BUSY);

		const other = await setup();
		expect((await other.mutate("hwcheck.start", check)).statusCode).toBe(200);
		const reason =
			"A hardware check is running on this server. Try again when it is over, or cancel the check first";
		expect(messageOf(await other.erase())).toBe(reason);
		const drives = (await other.query("disk.drives")).json().result
			.data as ListedDriveList;
		const stick = drives.drives.find((d) => d.removable);
		if (!stick) throw new Error("no stick in the mock");
		const { key: _key, ...facts } = stick;
		expect(
			messageOf(
				await other.mutate("disk.drive.format", {
					driveId: stick.id,
					expect: driveLayoutDigest(facts),
					target: stick.partitions[0]?.path,
					fs: "ext4",
					label: "x",
					confirm: `erase ${stick.path.slice(5)}`,
				}),
			),
		).toBe(reason);
	}, 30_000);

	test("work on a drive that was asked for is not begun once neod is about to restart", async () => {
		const t = await setup();
		const drives = (await t.query("disk.drives")).json().result
			.data as ListedDriveList;
		const stick = drives.drives.find((d) => d.removable);
		if (!stick) throw new Error("no stick in the mock");
		const { key: _key, ...facts } = stick;
		// the change that restarts neod takes its hold while the request is being checked
		let release = () => {};
		t.hooks.drives = () => {
			t.hooks.drives = undefined;
			release = t.restart.hold();
		};
		const answer = await t.mutate("disk.drive.format", {
			driveId: stick.id,
			expect: driveLayoutDigest(facts),
			target: stick.partitions[0]?.path,
			fs: "ext4",
			label: "x",
			confirm: `erase ${stick.path.slice(5)}`,
		});
		expect(messageOf(answer)).toBe(
			"neod is about to restart. Try again in a moment.",
		);
		release();
	}, 30_000);

	test("a machine lies on a data disk: it holds the disk while it runs, and does not start while the disk is stopped", async () => {
		const t = await setup({ features: ["settings", "machines"] });
		expect((await t.erase()).statusCode).toBe(200);
		const disks = async () =>
			(await t.query("disk.data.list")).json().result.data.disks;
		await vi.waitFor(
			async () => expect(await disks()).toMatchObject([{ state: "ready" }]),
			{ timeout: 20_000 },
		);
		expect((await t.query("machines.places")).json().result.data).toMatchObject(
			[
				{ place: "system", ready: true },
				{ place: "disk1", name: "Archive", ready: true },
			],
		);
		let n = 0;
		const opId = () => {
			n += 1;
			return `0f0f0f0f-0000-4000-8000-00000000010${n}`;
		};
		const made = await t.mutate("machines.create", {
			opId: opId(),
			name: "vm-1",
			preset: "linux",
			source: { kind: "blank" },
			vcpus: 1,
			memoryMiB: 1024,
			diskGiB: 8,
			diskBus: "virtio",
			network: { kind: "nat" },
			startAfter: true,
			place: "disk1",
		});
		expect(made.statusCode).toBe(200);
		const get = async () =>
			(
				await t.query(
					`machines.get?input=${encodeURIComponent(JSON.stringify({ name: "vm-1" }))}`,
				)
			).json().result?.data;
		await vi.waitFor(
			async () => {
				expect(await get()).toMatchObject({ state: "running", busy: null });
			},
			{ timeout: 20_000 },
		);
		expect((await get()).disks).toMatchObject([
			{
				pool: "neo-disk1",
				path: "/srv/disks/disk1/neod/machines/vm-1-disk0.qcow2",
			},
		]);
		expect(messageOf(await t.mutate("disk.data.stop", { slot: "disk1" }))).toBe(
			"Archive is in use by vm-1. Stop that first.",
		);
		expect(
			(
				await t.mutate("machines.power", {
					name: "vm-1",
					action: "forceOff",
					opId: opId(),
				})
			).statusCode,
		).toBe(200);
		expect(
			(await t.mutate("disk.data.stop", { slot: "disk1" })).statusCode,
		).toBe(200);
		expect(
			messageOf(
				await t.mutate("machines.power", {
					name: "vm-1",
					action: "start",
					opId: opId(),
				}),
			),
		).toBe("The disk Archive is not connected");
	}, 60_000);

	const COMPOSE =
		"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - /srv/disks/disk1/films:/data\n";

	test("a stack with a folder on a data disk stops when the disk goes and starts when it is back", async () => {
		vi.stubEnv("NEO_NAS_WATCH_MS", "50");
		const t = await setup({ features: ["settings", "docker"] });
		expect((await t.erase()).statusCode).toBe(200);
		const disks = async () =>
			(await t.query("disk.data.list")).json().result.data.disks;
		await vi.waitFor(
			async () => expect(await disks()).toMatchObject([{ state: "ready" }]),
			{ timeout: 20_000 },
		);
		const created = await t.mutate("stacks.create", {
			opId: "0f0f0f0f-0000-4000-8000-000000000001",
			name: "films",
			source: { kind: "inline" },
			compose: COMPOSE,
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
		});
		expect(created.statusCode).toBe(200);
		const deploy = async (opId: string) =>
			t.mutate("stacks.deploy", { name: "films", opId, acknowledge: [] });
		expect(
			(await deploy("0f0f0f0f-0000-4000-8000-000000000002")).statusCode,
		).toBe(200);
		const state = async () =>
			(await t.query("stacks.list"))
				.json()
				.result.data.find((s: { name: string }) => s.name === "films")?.state;
		const reaches = (wanted: string) =>
			vi.waitFor(async () => expect(await state()).toBe(wanted), {
				timeout: 20_000,
				interval: 100,
			});
		await reaches("running");
		// the disk is used now: it is not taken out of use
		const stop = await t.mutate("disk.data.stop", { slot: "disk1" });
		expect(messageOf(stop)).toBe(
			"Archive is in use by stack films. Stop that first.",
		);

		t.disk.away = true;
		await reaches("waiting-disk");
		// Home has one item for the disk, saying what waits, and none for the stack
		await vi.waitFor(
			async () => {
				const items = (await t.query("attention.list")).json().result.data;
				const ids = items.map((i: { id: string }) => i.id);
				expect(ids).toContain("data-disk-missing:disk1");
				expect(ids.filter((id: string) => id.includes("films"))).toEqual([]);
				expect(
					items.find((i: { id: string }) => i.id === "data-disk-missing:disk1")
						.detail,
				).toBe("1 app waits for it. Nothing is written elsewhere.");
			},
			{ timeout: 40_000, interval: 500 },
		);
		expect(
			messageOf(await deploy("0f0f0f0f-0000-4000-8000-000000000003")),
		).toBe("The disk Archive is not connected");

		t.disk.away = false;
		// back, and not yet for long enough
		await vi.waitFor(async () =>
			expect(await disks()).toMatchObject([{ state: "ready" }]),
		);
		await new Promise((r) => setTimeout(r, 200));
		expect(await state()).toBe("waiting-disk");
		t.time.ahead += 31_000;
		await reaches("running");

		// what runs says when the stack stops; what a deploy would mount says whether it may
		const id = async () =>
			(await t.query("stacks.list"))
				.json()
				.result.data.find((s: { name: string }) => s.name === "films").id;
		const save = async (text: string) => {
			const input = encodeURIComponent(JSON.stringify({ name: "films" }));
			const old = (await t.query(`stacks.compose.get?input=${input}`)).json()
				.result.data;
			const saved = await t.mutate("stacks.compose.save", {
				name: "films",
				id: await id(),
				text,
				baseSha256: old.sha256,
			});
			expect([saved.statusCode, messageOf(saved)]).toEqual([200, undefined]);
		};
		// a saved text that names a place without a disk: nothing runs from it
		await save(COMPOSE.replace("disk1", "disk2"));
		await new Promise((r) => setTimeout(r, 500));
		expect(await state()).toBe("running");
		// it may not be deployed, and what runs goes on
		expect(
			messageOf(await deploy("0f0f0f0f-0000-4000-8000-000000000004")),
		).toBe("There is no data disk at /srv/disks/disk2");
		await new Promise((r) => setTimeout(r, 300));
		expect(await state()).toBe("running");

		// the disk goes; a deploy that takes the stack off it may start
		await save(COMPOSE);
		t.disk.away = true;
		await reaches("waiting-disk");
		await save(COMPOSE.replace("/srv/disks/disk1/films", "/srv/films"));
		expect(
			(await deploy("0f0f0f0f-0000-4000-8000-000000000005")).statusCode,
		).toBe(200);
		await reaches("running");
		await new Promise((r) => setTimeout(r, 500));
		expect(await state()).toBe("running");
	}, 90_000);

	test("an app whose data neod put on a data disk waits for it, holds it, and moves home and away", async () => {
		vi.stubEnv("NEO_NAS_WATCH_MS", "50");
		const t = await setup({ features: ["settings", "docker"] });
		const create = (opId: string) =>
			t.mutate("stacks.create", {
				opId,
				name: "notes",
				source: { kind: "inline" },
				compose:
					"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n",
				tags: [],
				description: "",
				env: [],
				internal: null,
				publicHostname: null,
				deploy: false,
				dataPlace: "disk1",
			});
		const op = (n: number) =>
			`0f0f0f0f-0000-4000-8000-0000000001${String(n).padStart(2, "0")}`;
		// no such disk yet: there is no app either
		expect((await create(op(1))).statusCode).not.toBe(200);
		expect(
			(await t.query("stacks.list")).json().result.data,
		).not.toContainEqual(expect.objectContaining({ name: "notes" }));
		expect((await t.erase()).statusCode).toBe(200);
		await vi.waitFor(
			async () =>
				expect(
					(await t.query("disk.data.list")).json().result.data.disks,
				).toMatchObject([{ state: "ready" }]),
			{ timeout: 20_000 },
		);
		expect((await create(op(2))).statusCode).toBe(200);
		const deploy = (n: number) =>
			t.mutate("stacks.deploy", {
				name: "notes",
				opId: op(n),
				acknowledge: [],
			});
		expect((await deploy(3)).statusCode).toBe(200);
		const reaches = (wanted: string) =>
			vi.waitFor(
				async () =>
					expect(
						(await t.query("stacks.list"))
							.json()
							.result.data.find((s: { name: string }) => s.name === "notes"),
					).toMatchObject({ state: wanted, busy: null }),
				{ timeout: 20_000, interval: 100 },
			);
		await reaches("running");
		const input = encodeURIComponent(JSON.stringify({ name: "notes" }));
		const data = async () =>
			(await t.query(`stacks.data.get?input=${input}`)).json().result.data;
		expect(await data()).toMatchObject({
			place: "disk1",
			places: [{ place: "system" }, { place: "disk1", name: "Archive" }],
			items: [
				{
					name: "data",
					place: "disk1",
					home: false,
					uses: [{ service: "web", target: "/data" }],
				},
			],
			old: [],
			running: true,
			blocked: null,
		});
		const placed = async () =>
			(await t.query("docker.volumes.list?input=%7B%7D"))
				.json()
				.result.data.filter((v: { data?: unknown }) => v.data);
		const [volume] = await placed();
		expect(volume.data).toEqual({
			state: "used",
			stack: "notes",
			name: "data",
			placeName: "Archive",
		});
		expect(
			messageOf(
				await t.mutate("docker.volumes.remove", {
					name: volume.name,
					confirm: volume.name,
				}),
			),
		).toContain("This is the data of the app notes");
		expect(messageOf(await t.mutate("disk.data.stop", { slot: "disk1" }))).toBe(
			"Archive is in use by stack notes. Stop that first.",
		);

		t.disk.away = true;
		await reaches("waiting-disk");
		expect(messageOf(await deploy(4))).toBe(
			"The disk Archive is not connected",
		);
		t.disk.away = false;
		await vi.waitFor(async () =>
			expect(
				(await t.query("disk.data.list")).json().result.data.disks,
			).toMatchObject([{ state: "ready" }]),
		);
		await new Promise((r) => setTimeout(r, 200));
		t.time.ahead += 31_000;
		await reaches("running");

		// its data was on the disk that had this place before: one that is ready there does not do
		const [is] = t.db.select().from(stackData).all();
		t.db
			.update(stackData)
			.set({ disk: "9".repeat(32) })
			.run();
		expect(messageOf(await deploy(8))).toContain(
			"Another disk is at the place disk1 now",
		);
		expect((await data()).blocked).toContain(
			"Another disk is at the place disk1 now",
		);
		t.db
			.update(stackData)
			.set({ disk: is?.disk ?? null })
			.run();

		const moved = await t.mutate("stacks.data.move", {
			name: "notes",
			opId: op(5),
			to: "system",
			stop: true,
		});
		expect([moved.statusCode, messageOf(moved)]).toEqual([200, undefined]);
		await vi.waitFor(async () => expect((await data()).old).toHaveLength(1), {
			timeout: 20_000,
		});
		await reaches("running");
		expect(await data()).toMatchObject({
			place: "system",
			items: [{ name: "data", place: "system" }],
			old: [{ name: "data", place: "disk1", why: "moved" }],
		});
		// the old copy is called what it is, and only its own button deletes it
		const old = (await placed()).find(
			(v: { data: { state: string } }) => v.data.state === "moved",
		);
		expect(old).toMatchObject({ inUse: false, data: { placeName: "Archive" } });
		expect(
			messageOf(
				await t.mutate("docker.volumes.remove", {
					name: old.name,
					confirm: old.name,
				}),
			),
		).toContain("old copy");
		expect(
			(await t.mutate("stacks.data.deleteCopy", { id: old.data.copy }))
				.statusCode,
		).toBe(200);
		await vi.waitFor(async () => expect((await data()).old).toEqual([]), {
			timeout: 20_000,
		});

		expect(
			t.db
				.select()
				.from(audit)
				.all()
				.map((r) => `${r.action} ${r.target}`)
				.filter((x) => x.startsWith("stack.data")),
		).toEqual([
			"stack.data.move notes from Archive to System disk",
			"stack.data.deleteCopy notes data on Archive",
		]);
	}, 90_000);

	test("the disk of an app is forgotten and connected again: the app starts there, moves, and its old copies are listed", async () => {
		vi.stubEnv("NEO_NAS_WATCH_MS", "50");
		const t = await setup({ features: ["settings", "docker"] });
		const op = (n: number) =>
			`0f0f0f0f-0000-4000-8000-0000000002${String(n).padStart(2, "0")}`;
		const get = async (path: string) =>
			(await t.query(path)).json().result.data;
		const byName = encodeURIComponent(JSON.stringify({ name: "notes" }));
		const data = () => get(`stacks.data.get?input=${byName}`);
		const reaches = (wanted: string) =>
			vi.waitFor(
				async () =>
					expect(
						(await get("stacks.list")).find(
							(x: { name: string }) => x.name === "notes",
						).state,
					).toBe(wanted),
				{ timeout: 20_000 },
			);
		const ready = () =>
			vi.waitFor(
				async () =>
					expect((await get("disk.data.list")).disks).toMatchObject([
						{ slot: "disk1", state: "ready" },
					]),
				{ timeout: 20_000 },
			);
		const ok = async (path: string, input: object) => {
			const answer = await t.mutate(path, input);
			expect([answer.statusCode, messageOf(answer)]).toEqual([200, undefined]);
		};
		/** It is taken off the list while it is away, and connected again. */
		const again = async () => {
			expect(await t.forget()).toBe(0);
			expect((await get("disk.data.list")).disks).toEqual([]);
			t.disk.away = false;
			const answer = await t.keep();
			expect([answer.statusCode, messageOf(answer)]).toEqual([200, undefined]);
			await ready();
			await new Promise((r) => setTimeout(r, 200));
			t.time.ahead += 31_000;
		};
		const move = async (n: number, to: string, old: number) => {
			await ok("stacks.data.move", {
				name: "notes",
				opId: op(n),
				to,
				stop: true,
			});
			await vi.waitFor(
				async () => expect((await data()).old).toHaveLength(old),
				{ timeout: 20_000 },
			);
		};
		expect((await t.erase()).statusCode).toBe(200);
		await ready();
		await ok("stacks.create", {
			opId: op(1),
			name: "notes",
			source: { kind: "inline" },
			compose:
				"services:\n  web:\n    image: busybox:1.36\n    command: sleep 3600\n    volumes:\n      - data:/data\nvolumes:\n  data: {}\n",
			tags: [],
			description: "",
			env: [],
			internal: null,
			publicHostname: null,
			deploy: false,
			dataPlace: "disk1",
		});
		await ok("stacks.deploy", { name: "notes", opId: op(2), acknowledge: [] });
		await reaches("running");
		t.disk.away = true;
		await reaches("waiting-disk");
		await again();
		// it waited for this disk, and nobody has to start it
		await reaches("running");
		expect((await data()).blocked).toBeNull();
		await move(3, "system", 1);
		await reaches("running");

		// nothing but the old copy names the disk now
		t.disk.away = true;
		await again();
		expect(await data()).toMatchObject({
			place: "system",
			old: [
				{ name: "data", place: "disk1", placeName: "Archive", gone: false },
			],
		});
		await move(4, "disk1", 2);
		await reaches("running");

		// stopped by the owner: it stays off when the disk is back, and starts when the owner says so
		await ok("stacks.action", { name: "notes", action: "stop", opId: op(5) });
		await reaches("stopped");
		t.disk.away = true;
		await again();
		await new Promise((r) => setTimeout(r, 500));
		await reaches("stopped");
		await ok("stacks.action", { name: "notes", action: "up", opId: op(6) });
		await reaches("running");
	}, 90_000);

	test("while neod is updated no disk is set up", async () => {
		const t = await setup();
		t.db
			.insert(neoUpdate)
			.values({
				id: "0123456789abcdef",
				kind: "update",
				fromVersion: "1",
				toVersion: "2",
				state: "preparing",
				fromMigrations: 1,
				toMigrations: 1,
				actor: "owner",
				startedAt: Date.now(),
			})
			.run();
		expect(messageOf(await t.erase())).toBe(
			"neod is being updated. Wait until that is done.",
		);
	}, 30_000);
});

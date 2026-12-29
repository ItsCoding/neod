import { PassThrough, type Readable } from "node:stream";
import {
	createHost,
	createMockHelper,
	createMockHostSettings,
	type HelperClient,
} from "@neo/host";
import {
	CLOUD_INIT_TEXT,
	FeatureId,
	NeoError,
	OLDER_HELPER_TEXT,
} from "@neo/shared";
import { desc, eq } from "drizzle-orm";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf, sessionOn } from "../test/signin.js";
import { PRESET, writePolicy } from "./access/policy.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { audit, boxAdoption, job, setting } from "./db/schema.js";
import type { FilesService } from "./files/service.js";
import { HOLDING_TEXT } from "./host-settings/gate.js";

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	opts: {
		helper?: (real: HelperClient) => HelperClient;
		/** Origins of `NEO_ORIGINS` beside the one the requests of a test come from. */
		origins?: string[];
		unfinishedRename?: string;
		cloudInit?: boolean;
		/** The zone the mock host starts in. */
		zone?: string;
		/** Changes to the mock host before the app is made with it. */
		tune?: (host: ReturnType<typeof createHost>) => void;
		/** The files service of this server; without one an upload has nowhere to go. */
		files?: FilesService;
	} = {},
) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => Date.now() });
	// a restart that is far away: nothing changes under a test by itself
	const settings = createMockHostSettings({
		restartMs: 3_600_000,
		...(opts.zone ? { zone: opts.zone } : {}),
		...(opts.unfinishedRename
			? { unfinishedRename: opts.unfinishedRename }
			: {}),
		...(opts.cloudInit ? { cloudInit: true } : {}),
	});
	const calls: { op: string; args: unknown }[] = [];
	const host = createHost(
		{ NEO_HOST: "mock" },
		{ mockHelper: { hostSettings: settings } },
	);
	opts.tune?.(host);
	const inner = opts.helper
		? opts.helper(host.helper)
		: createMockHelper({ hostSettings: settings });
	const helper: HelperClient = {
		available: () => inner.available(),
		call: (op, args, callOpts) => {
			if (op.startsWith("host.") && op !== "host.settings.check")
				calls.push({ op, args });
			return inner.call(op, args, callOpts);
		},
	};
	const app = await createApp({
		db,
		auth,
		host: { ...host, helper },
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		...(opts.files ? { files: opts.files } : {}),
		config: {
			origins: [ORIGIN, ...(opts.origins ?? [])],
			features: [...FeatureId.options],
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
	});
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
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
	await app.ready();
	const query = (path: string) =>
		app.inject({ method: "GET", url: `/trpc/${path}`, headers: { cookie } });
	const confirm = async () => {
		const session = auth.validate(cookie, "lan");
		if (!session) throw new Error("no session");
		await auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
	};
	const mutate = async (path: string, input?: unknown, critical = true) => {
		if (critical) await confirm();
		return app.inject({
			method: "POST",
			url: `/trpc/${path}`,
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/json",
			},
			payload: JSON.stringify(input ?? {}),
		});
	};
	const audited = () =>
		db
			.select()
			.from(audit)
			.orderBy(desc(audit.id))
			.all()
			.filter((row) => row.action.startsWith("host."));
	const addJob = (kind: string, runner: "in-process" | "runner") =>
		db
			.insert(job)
			.values({
				id: "aaaaaaaaaaaa",
				kind,
				state: "running",
				progress: null,
				message: "",
				createdAt: T0,
				updatedAt: T0,
				target: "web",
				steps: [],
				params: {},
				runner,
			})
			.run();
	const upload = (body: PassThrough) =>
		app.inject({
			method: "PUT",
			url: "/api/files/upload?dir=%2F&name=big.bin",
			headers: {
				origin: ORIGIN,
				cookie,
				"x-neo-csrf": csrf,
				"content-type": "application/octet-stream",
				"content-length": "5",
			},
			payload: body,
		});
	return {
		app,
		db,
		auth,
		calls,
		settings,
		query,
		mutate,
		audited,
		addJob,
		upload,
	};
}

const messageOf = (res: { json(): { error?: { message?: string } } }) =>
	res.json().error?.message ?? "";

describe("reading", () => {
	test("host.time.get tells the clock, the zone, the name and what neod runs with", async () => {
		const t = await setup();
		const before = Date.now();
		const res = await t.query("host.time.get");
		expect(res.statusCode, res.body).toBe(200);
		const data = res.json().result.data;
		expect(data).toMatchObject({
			zone: "Europe/Berlin",
			ntp: { supported: true, enabled: true, synchronized: true },
			hostName: "neo-host",
			running: { zone: "Europe/Berlin", hostName: "neo-host" },
			helper: "ready",
		});
		expect(data.now).toBeGreaterThanOrEqual(before);
	});

	test("host.timezones is the host's own list", async () => {
		const t = await setup();
		const res = await t.query("host.timezones");
		expect(res.json().result.data).toContain("Asia/Tokyo");
	});

	test.each([
		["old", new NeoError("INVALID", "Unknown operation")],
		["down", new NeoError("UNAVAILABLE", "neo-helper is not running")],
	])("a helper that is %s leaves the page readable", async (state, error) => {
		const t = await setup({
			helper: (real) => ({
				available: () => real.available(),
				call: () => Promise.reject(error),
			}),
		});
		const res = await t.query("host.time.get");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toMatchObject({
			zone: "Europe/Berlin",
			helper: state,
		});
	});

	test("needs a signed-in session", async () => {
		const t = await setup();
		const res = await t.app.inject({
			method: "GET",
			url: "/trpc/host.time.get",
		});
		expect(res.statusCode).toBe(401);
	});
});

describe("host.timezone.set", () => {
	test("takes the password, sets the zone and is audited with old and new", async () => {
		const t = await setup();
		const unconfirmed = await t.mutate(
			"host.timezone.set",
			{ zone: "Asia/Tokyo" },
			false,
		);
		expect(unconfirmed.statusCode).toBe(403);
		expect(t.calls).toEqual([]);
		const id = (await t.query("host.time.get")).json().result.data.running.id;
		const res = await t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toEqual({ replaces: id });
		expect(t.calls).toEqual([
			{ op: "host.timezone.set", args: { zone: "Asia/Tokyo" } },
			{ op: "host.neod.restart", args: {} },
		]);
		expect(t.audited()).toMatchObject([
			{ action: "host.timezone.set", target: "Europe/Berlin -> Asia/Tokyo" },
		]);
	});

	test.each(["../../etc/passwd", "UTC\n", ""])(
		"%j never reaches the helper",
		async (zone) => {
			const t = await setup();
			const res = await t.mutate("host.timezone.set", { zone });
			expect(res.statusCode).toBe(400);
			expect(t.calls).toEqual([]);
		},
	);

	test("a zone the host does not list is refused before the helper", async () => {
		const t = await setup();
		const res = await t.mutate("host.timezone.set", { zone: "Mars/Olympus" });
		expect(res.statusCode).toBe(400);
		expect(messageOf(res)).toContain("not in the host's list");
		expect(t.calls).toEqual([]);
	});

	test("the zone the server already has, and neod too, changes nothing", async () => {
		const t = await setup();
		const res = await t.mutate("host.timezone.set", { zone: "Europe/Berlin" });
		expect(res.statusCode).toBe(400);
		expect(t.calls).toEqual([]);
	});

	test("a job that runs inside neod is in the way, and no password is used up", async () => {
		const t = await setup();
		t.addJob("vuln.scan", "in-process");
		const res = await t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });
		expect(res.statusCode).toBe(409);
		expect(messageOf(res)).toContain("vuln.scan");
		expect(t.calls).toEqual([]);
	});

	test("a restore is in the way, wherever it runs", async () => {
		const t = await setup();
		t.addJob("vm.restore", "runner");
		const res = await t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });
		expect(res.statusCode).toBe(409);
		expect(t.calls).toEqual([]);
	});

	test("a job in a unit of its own is not in the way", async () => {
		const t = await setup();
		t.addJob("vm.backup", "runner");
		const res = await t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });
		expect(res.statusCode, res.body).toBe(200);
	});

	test("an open box setup is in the way", async () => {
		const t = await setup();
		t.db
			.insert(boxAdoption)
			.values({
				id: "box-0a1b2c3d",
				name: "shed",
				color: "teal",
				secretHash: "x",
				controlPublic: "x",
				terminalPublic: "x",
				releaseFile: "x",
				releaseSha256: "x",
				script: "x",
				state: "waiting",
				createdAt: Date.now(),
				expiresAt: Date.now() + 600_000,
			})
			.run();
		const res = await t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });
		expect(res.statusCode).toBe(409);
		expect(messageOf(res)).toContain("box");
		expect(t.calls).toEqual([]);
	});

	test("an older helper gives one sentence, and the refusal is audited", async () => {
		const t = await setup({
			helper: (real) => ({
				available: () => real.available(),
				call: () =>
					Promise.reject(new NeoError("INVALID", "Unknown operation")),
			}),
		});
		const res = await t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });
		expect(res.statusCode).toBe(503);
		expect(messageOf(res)).toBe(OLDER_HELPER_TEXT);
		expect(t.audited()).toMatchObject([
			{
				action: "host.timezone.set",
				target: "Europe/Berlin -> Asia/Tokyo",
				detail: { failed: OLDER_HELPER_TEXT },
			},
		]);
	});

	test("a network that only looks at Settings changes nothing", async () => {
		const t = await setup();
		// the recommended policy: Settings is view only over Tailscale
		writePolicy(t.db, structuredClone(PRESET), "test", Date.now());
		const away = sessionOn(t.db, "tailscale", Date.now());
		const from = (method: "GET" | "POST", path: string) =>
			t.app.inject({
				method,
				url: `/trpc/${path}`,
				remoteAddress: "100.101.102.103",
				headers: {
					origin: ORIGIN,
					cookie: away.cookie,
					"x-neo-csrf": away.csrf,
					...(method === "POST" ? { "content-type": "application/json" } : {}),
				},
				...(method === "POST"
					? { payload: JSON.stringify({ zone: "Asia/Tokyo" }) }
					: {}),
			});
		const res = await from("POST", "host.timezone.set");
		expect(res.statusCode, res.body).toBe(403);
		expect(t.calls).toEqual([]);
		const read = await from("GET", "host.time.get");
		expect(read.statusCode, read.body).toBe(200);
	});
});

describe("a zone that times cannot be computed in", () => {
	test("is not offered and is refused before the helper", async () => {
		const t = await setup();
		const zones = (await t.query("host.timezones")).json().result.data;
		expect(zones).not.toContain("Factory");
		const res = await t.mutate("host.timezone.set", { zone: "Factory" });
		expect(res.statusCode).toBe(400);
		expect(t.calls).toEqual([]);
	});

	test("a server that already runs in one is read, and takes another", async () => {
		const t = await setup({ zone: "Factory" });
		const view = await t.query("host.time.get");
		expect(view.statusCode, view.body).toBe(200);
		expect(view.json().result.data).toMatchObject({
			zone: "Factory",
			zoneUsable: false,
		});
		const res = await t.mutate("host.timezone.set", { zone: "Europe/Berlin" });
		expect(res.statusCode, res.body).toBe(200);
		expect(t.audited()).toMatchObject([
			{ action: "host.timezone.set", target: "Factory -> Europe/Berlin" },
		]);
	});
});

/** A promise a test settles when it wants to. */
function deferred() {
	let release = () => {};
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

/** A files service that only takes uploads, and says when the first one reached it. */
function uploadsOnly() {
	const reached = deferred();
	const files = {
		maxUploadBytes: 1_000,
		avoidFrom: () => {},
		fenceDisks: () => {},
		upload: async (input: { stream: Readable; name: string }) => {
			reached.release();
			let size = 0;
			for await (const piece of input.stream) size += piece.length;
			return { size, name: input.name };
		},
	};
	return { files: files as unknown as FilesService, reached };
}

describe("what runs while neod would restart", () => {
	const change = (t: Awaited<ReturnType<typeof setup>>) =>
		t.mutate("host.timezone.set", { zone: "Asia/Tokyo" });

	test("an operation on a machine is in the way", async () => {
		const held = deferred();
		const reached = deferred();
		const t = await setup({
			tune: (host) => {
				host.vm.power = () => {
					reached.release();
					return held.promise;
				};
			},
		});
		const power = t.mutate("machines.power", {
			name: "haos",
			action: "start",
			opId: "11111111-1111-4111-8111-111111111111",
		});
		await reached.promise;
		const res = await change(t);
		expect(res.statusCode, res.body).toBe(409);
		expect(messageOf(res)).toContain("machine is being worked on (haos)");
		expect(t.calls).toEqual([]);
		// a network that does not see the machines is not told which one
		const policy = structuredClone(PRESET);
		policy.levels.machines.lan = "hidden";
		writePolicy(t.db, policy, "test", Date.now());
		expect(messageOf(await change(t))).toContain(
			"A machine is being worked on. Wait until that is done.",
		);
		held.release();
		expect((await power).statusCode).toBe(200);
		expect((await change(t)).statusCode).toBe(200);
	});

	test("an upload of a file is in the way", async () => {
		const { files, reached } = uploadsOnly();
		const t = await setup({ files });
		const body = new PassThrough();
		// inject sends only once it is waited for
		const upload = t.upload(body).then((res) => res);
		await reached.promise;
		const res = await change(t);
		expect(res.statusCode, res.body).toBe(409);
		expect(messageOf(res)).toContain("file is being uploaded");
		body.end("hello");
		const done = await upload;
		expect(done.statusCode, done.body).toBe(200);
		expect((await change(t)).statusCode).toBe(200);
	});

	/** A setup whose helper stops inside the change until the test lets it go on. */
	async function midway(during?: () => void) {
		const held = deferred();
		const reached = deferred();
		const settings = createMockHostSettings({ restartMs: 3_600_000 });
		const mock = createMockHelper({ hostSettings: settings });
		const t = await setup({
			helper: () => ({
				available: () => mock.available(),
				call: async (op, args, callOpts) => {
					if (op === "host.timezone.set") {
						during?.();
						reached.release();
						await held.promise;
					}
					return mock.call(op, args, callOpts);
				},
			}),
		});
		return { t, held, reached };
	}

	test("nothing new starts while the change is under way", async () => {
		const { t, held, reached } = await midway();
		const changing = change(t);
		await reached.promise;
		const other = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(other.statusCode, other.body).toBe(409);
		expect(messageOf(other)).toBe(HOLDING_TEXT);
		const body = new PassThrough();
		body.end("hello");
		const upload = await t.upload(body);
		expect(upload.statusCode, upload.body).toBe(503);
		expect(upload.json().error).toBe(HOLDING_TEXT);
		held.release();
		expect((await changing).statusCode).toBe(200);
		// the restart is on its way: still nothing new
		const after = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(after.statusCode).toBe(409);
	});

	test("what started during the change keeps neod from restarting, and the answer says so", async () => {
		let start = () => {};
		const { t, held, reached } = await midway(() => start());
		start = () => t.addJob("vuln.scan", "in-process");
		const changing = change(t);
		await reached.promise;
		held.release();
		const res = await changing;
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data.notRestarted).toContain("vuln.scan");
		expect(t.calls.map((c) => c.op)).toEqual(["host.timezone.set"]);
		expect(t.audited()).toMatchObject([
			{
				action: "host.timezone.set",
				detail: { notRestarted: expect.stringContaining("vuln.scan") },
			},
		]);
		const later = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(later.statusCode, later.body).toBe(200);
	});

	test("a change the helper refuses lets new work in again", async () => {
		const settings = createMockHostSettings({ restartMs: 3_600_000 });
		const mock = createMockHelper({ hostSettings: settings });
		const t = await setup({
			helper: () => ({
				available: () => mock.available(),
				call: (op, args, callOpts) =>
					op === "host.timezone.set"
						? Promise.reject(new NeoError("CONFLICT", "An update is running."))
						: mock.call(op, args, callOpts),
			}),
		});
		expect((await change(t)).statusCode).toBe(409);
		const later = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(later.statusCode, later.body).toBe(200);
	});

	test("a restart that is not taken is said, and new work goes on", async () => {
		const settings = createMockHostSettings({ restartMs: 3_600_000 });
		const mock = createMockHelper({ hostSettings: settings });
		const t = await setup({
			helper: () => ({
				available: () => mock.available(),
				call: (op, args, callOpts) =>
					op === "host.neod.restart"
						? Promise.reject(
								new NeoError(
									"INTERNAL",
									"systemd did not take the restart of neod",
								),
							)
						: mock.call(op, args, callOpts),
			}),
		});
		const res = await change(t);
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data.notRestarted).toBe(
			"systemd did not take the restart of neod",
		);
		const later = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(later.statusCode, later.body).toBe(200);
	});
});

describe("host.ntp.set", () => {
	test("switches automatic time and is audited", async () => {
		const t = await setup();
		const res = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(res.statusCode, res.body).toBe(200);
		expect(t.calls).toEqual([{ op: "host.ntp.set", args: { enabled: false } }]);
		expect(t.audited()).toMatchObject([
			{ action: "host.ntp.set", target: "off" },
		]);
		const view = (await t.query("host.time.get")).json().result.data;
		expect(view.ntp.enabled).toBe(false);
	});

	test("a job does not stand in its way: nothing restarts", async () => {
		const t = await setup();
		t.addJob("vuln.scan", "in-process");
		const res = await t.mutate("host.ntp.set", { enabled: false }, false);
		expect(res.statusCode, res.body).toBe(200);
	});
});

describe("host.time.get and the rename", () => {
	test("says whether a rename is unfinished and where the panel opens", async () => {
		const t = await setup({
			origins: [
				"http://neo-host:8080",
				"https://neo-host.example.com",
				"https://neo-host.example-tailnet.ts.net",
				// the mock host's address
				"http://192.168.1.20:8080",
				"http://neo-host-2:8080",
			],
		});
		const data = (await t.query("host.time.get")).json().result.data;
		expect(data.renameUnfinished).toBeNull();
		expect(data.open).toEqual({
			byName: [
				"http://neo-host:8080",
				"https://neo-host.example-tailnet.ts.net",
			],
			// HTTPS names of the owner's: a rename leaves them as they are
			kept: [ORIGIN, "https://neo-host.example.com"],
			byAddress: "http://192.168.1.20:8080",
			locked: false,
		});
	});

	test("still names the addresses of the name neod runs under, once the server has another", async () => {
		const t = await setup({ origins: ["http://neo-host:8080"] });
		// a rename that got as far as the host name: neod has not restarted since
		t.settings.setName("attic");
		const data = (await t.query("host.time.get")).json().result.data;
		expect(data.hostName).toBe("attic");
		expect(data.open.byName).toEqual(["http://neo-host:8080"]);
	});

	test("names the rename that stopped before its end, and the name before it", async () => {
		const t = await setup({ unfinishedRename: "attic" });
		const data = (await t.query("host.time.get")).json().result.data;
		expect(data.renameUnfinished).toEqual({ to: "attic", was: "neo-host" });
	});
});

describe("host.name.set", () => {
	const rename = (t: Awaited<ReturnType<typeof setup>>, name: string) =>
		t.mutate("host.name.set", { name });
	const layoutOf = (t: Awaited<ReturnType<typeof setup>>) =>
		t.db.select().from(setting).where(eq(setting.key, "storage.layout")).get()
			?.value;

	test("takes the password, renames, keeps the backup folder and is audited with old and new", async () => {
		const t = await setup();
		const unconfirmed = await t.mutate(
			"host.name.set",
			{ name: "attic" },
			false,
		);
		expect(unconfirmed.statusCode).toBe(403);
		expect(t.calls).toEqual([]);
		const id = (await t.query("host.time.get")).json().result.data.running.id;
		const res = await rename(t, "attic");
		expect(res.statusCode, res.body).toBe(200);
		expect(res.json().result.data).toEqual({ replaces: id });
		expect(t.calls).toEqual([
			{ op: "host.name.set", args: { name: "attic" } },
			{ op: "host.neod.restart", args: {} },
		]);
		expect(t.audited()).toMatchObject([
			{ action: "host.name.set", target: "neo-host -> attic" },
		]);
		// the folder on the NAS is made from the name: the old one stays
		expect(layoutOf(t)).toMatchObject({ boxFolders: { local: "neo-host" } });
		const view = (await t.query("host.time.get")).json().result.data;
		expect(view.hostName).toBe("attic");
	});

	test.each(["", "-attic", "attic.lan", "Attic", "a b", "localhost", "42"])(
		"%j never reaches the helper",
		async (name) => {
			const t = await setup();
			const res = await rename(t, name);
			expect(res.statusCode).toBe(400);
			expect(t.calls).toEqual([]);
		},
	);

	test("the name the server already has changes nothing", async () => {
		const t = await setup();
		const res = await rename(t, "neo-host");
		expect(res.statusCode).toBe(400);
		expect(messageOf(res)).toBe("That is already the name");
		expect(t.calls).toEqual([]);
	});

	test("an unfinished rename can be run again with the name it already has", async () => {
		const t = await setup({ unfinishedRename: "neo-host" });
		const res = await rename(t, "neo-host");
		expect(res.statusCode, res.body).toBe(200);
		expect(t.calls).toEqual([
			{ op: "host.name.set", args: { name: "neo-host" } },
			{ op: "host.neod.restart", args: {} },
		]);
	});

	test("a server whose hosts file cloud-init writes is told so and not renamed", async () => {
		const t = await setup({ cloudInit: true });
		const view = (await t.query("host.time.get")).json().result.data;
		expect(view.cloudInit).toBe(true);
		const res = await rename(t, "attic");
		expect(res.statusCode).toBe(409);
		expect(messageOf(res)).toBe(CLOUD_INIT_TEXT);
		expect(t.calls).toEqual([]);
		expect(layoutOf(t)).toBeUndefined();
	});

	test("a job inside neod is in the way, and nothing is written", async () => {
		const t = await setup();
		t.addJob("vuln.scan", "in-process");
		const res = await rename(t, "attic");
		expect(res.statusCode).toBe(409);
		expect(t.calls).toEqual([]);
		expect(layoutOf(t)).toBeUndefined();
	});

	test("a storage layout that cannot be read stops the rename", async () => {
		const t = await setup();
		t.db
			.insert(setting)
			.values({ key: "storage.layout", value: { v: 9 }, updatedAt: T0 })
			.run();
		const res = await rename(t, "attic");
		expect(res.statusCode).toBe(409);
		expect(messageOf(res)).toContain("Nothing was renamed");
		expect(t.calls).toEqual([]);
	});

	test("an older helper gives one sentence, and the refusal is audited", async () => {
		const t = await setup({
			helper: (real) => ({
				available: () => real.available(),
				call: () =>
					Promise.reject(new NeoError("INVALID", "Unknown operation")),
			}),
		});
		const res = await rename(t, "attic");
		expect(res.statusCode).toBe(503);
		expect(messageOf(res)).toBe(OLDER_HELPER_TEXT);
		expect(t.audited()).toMatchObject([
			{
				action: "host.name.set",
				target: "neo-host -> attic",
				detail: { failed: OLDER_HELPER_TEXT },
			},
		]);
	});
});

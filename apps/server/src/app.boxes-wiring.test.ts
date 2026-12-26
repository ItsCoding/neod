import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHost, localTransport } from "@neo/host";
import type { FeatureId } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { hashMachineId } from "./agent/ops.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { hashSecret, readyHmac } from "./boxes/keys.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";
import { audit } from "./db/schema.js";

// The boxes module inside the real app on the mock host: the routes and procedures are mapped, nothing changes while no box is
// added, and a whole adoption works over HTTP with the built agent as a child process standing in for the new host.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = Date.now();
const RELEASE = "1.0.0";
const RELEASE_BYTES = Buffer.from("pretend this is a gzip of a release");
const agent = fileURLToPath(new URL("../dist/agent/main.js", import.meta.url));
const HOST_KEY =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOZ3jrOxVDTkqVNn2Zy5pcTrmWDtq1mDkXxlpX8kQ1Dp";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(
	features: FeatureId[] = ["settings"],
	over: Record<string, unknown> = {},
	more: {
		/** Runs on the database before the server starts. */
		prepare?: (db: ReturnType<typeof openDb>) => void;
		/** Takes the server's log, line by line. */
		log?: string[];
	} = {},
) {
	const dir = mkdtempSync(join(tmpdir(), "neo-boxes-wiring-"));
	const packages = join(dir, "packages");
	mkdirSync(packages);
	writeFileSync(
		join(packages, `neo-${RELEASE}-linux-amd64.tar.gz`),
		RELEASE_BYTES,
	);
	writeFileSync(
		join(packages, `neo-${RELEASE}-linux-arm64.tar.gz`),
		RELEASE_BYTES,
	);
	const db = openDb(":memory:");
	runMigrations(db);
	more.prepare?.(db);
	const auth = createAuth(db, { now: () => Date.now() });
	const { log } = more;
	const app = await createApp({
		db,
		auth,
		...(log
			? { logger: { stream: { write: (l: string) => void log.push(l) } } }
			: {}),
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		boxes: {
			packagesDir: packages,
			tmpDir: join(dir, "tmp"),
			release: RELEASE,
			transportFor: () =>
				localTransport({
					entry: agent,
					env: {
						PATH: process.env.PATH ?? "/usr/bin:/bin",
						NEO_AGENT_MOCK: "1",
						NEO_AGENT_RELEASE: RELEASE,
						NEO_AGENT_MACHINE_ID: "machine-of-box-2",
					},
				}),
			...over,
		},
		config: {
			origins: [ORIGIN],
			features,
			version: "1",
			cookieSecure: "false",
		},
	});
	cleanup.push(async () => {
		await app.close();
		db.$client.close();
		rmSync(dir, { recursive: true, force: true });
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
	const query = (path: string, input?: unknown) =>
		app.inject({
			method: "GET",
			url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
			headers: { cookie },
		});
	const mutate = async (path: string, input?: unknown, critical = false) => {
		if (critical) {
			const session = auth.validate(cookie, "lan");
			if (!session) throw new Error("no session");
			await auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
		}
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
	await app.ready();
	return { app, db, query, mutate };
}

describe("the history of a removed box that cannot be removed", () => {
	// with Activity its service removes it, without it the server does by itself
	test.each<{ name: string; features: FeatureId[] }>([
		{ name: "with Activity", features: ["settings", "activity"] },
		{ name: "without Activity", features: ["settings"] },
	])("is logged as that, $name", async ({ features }) => {
		const log: string[] = [];
		await setup(
			features,
			{},
			{
				log,
				prepare: (db) =>
					db.$client.exec(
						`insert into activity_box_sample (box, ts, tier, kind, key) values ('box-000000ff', ${Date.now()}, 'm1', 'host', 'host');
						 create trigger boom before delete on activity_box_sample begin select raise(abort, 'boom'); end`,
					),
			},
		);
		const written = log
			.map((line) => JSON.parse(line) as { msg: string; message?: string })
			.filter((line) => line.message === "boom")
			.map((line) => line.msg);
		expect([...new Set(written)]).toEqual([
			"removing the history of a removed box failed",
		]);
	});
});

describe("with no box added", () => {
	test("the list is this server alone, attention is empty, and the setup routes are 404 for any id", async () => {
		const t = await setup();
		const list = (await t.query("boxes.list")).json().result.data;
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ id: "local", link: "online" });
		expect((await t.query("attention.list")).json().result.data).toEqual([]);
		for (const [method, suffix] of [
			["GET", "script"],
			["GET", "release"],
			["POST", "ready"],
		] as const) {
			const res = await t.app.inject({
				method,
				url: `/api/boxes/setup/box-0a1b2c3d/${suffix}`,
				payload:
					method === "POST"
						? {
								machineId: "0".repeat(32),
								port: 22,
								hostKey: HOST_KEY,
								hmac: "0".repeat(64),
							}
						: undefined,
			});
			expect(res.statusCode).toBe(404);
		}
	});

	test("this server is renamed and coloured in the panel, and the lists use that", async () => {
		const t = await setup(["settings", "terminal"]);
		const own = async () => (await t.query("boxes.list")).json().result.data[0];
		expect(await own()).toMatchObject({
			id: "local",
			name: hostname(),
			color: "blue",
		});
		for (const bad of [
			{ id: "local", name: "", color: "blue" },
			{ id: "local", name: "Attic", color: "red;" },
			{ id: "local", name: "Attic", color: "#FFF" },
			{ id: "local", name: "x".repeat(41), color: "blue" },
		])
			expect((await t.mutate("boxes.rename", bad)).statusCode).toBe(400);
		// a colour alone needs no name
		expect(
			(await t.mutate("boxes.rename", { id: "local", color: "teal" }))
				.statusCode,
		).toBe(200);
		expect(await own()).toMatchObject({ name: hostname(), color: "teal" });
		const res = await t.mutate("boxes.rename", {
			id: "local",
			name: "Attic",
			color: "#a1b2c3",
		});
		expect(res.statusCode).toBe(200);
		expect(await own()).toMatchObject({
			id: "local",
			name: "Attic",
			color: "#a1b2c3",
			colorPicked: true,
		});
		const row = t.db
			.select()
			.from(audit)
			.all()
			.filter((r) => r.action === "box.rename")
			.at(-1);
		expect(row).toMatchObject({
			target: "Attic",
			detail: { id: "local", was: hostname() },
		});
		const targets = (await t.query("terminal.targets.list")).json().result.data;
		expect(targets[0]).toMatchObject({
			id: "host",
			label: "Attic",
			colour: "#a1b2c3",
		});
		// and back to no colour: the card is blue again and no target is marked
		expect(
			(await t.mutate("boxes.rename", { id: "local", color: null })).statusCode,
		).toBe(200);
		expect(await own()).toMatchObject({ name: "Attic", color: "blue" });
		expect(await own()).not.toHaveProperty("colorPicked");
		expect(
			(await t.query("terminal.targets.list")).json().result.data[0],
		).not.toHaveProperty("colour");
	});

	test("this server's name also titles what neod titles itself", async () => {
		const t = await setup(["settings", "terminal", "vscode"]);
		await t.mutate("boxes.rename", {
			id: "local",
			name: "Attic",
			color: "teal",
		});
		// a session sent as "Attic" is one neod named: stored as such, so it follows the name
		const session = (
			await t.mutate("terminal.sessions.create", {
				target: "host",
				name: "Attic",
			})
		).json().result.data;
		expect(session.named).toBe(false);
		// the title of the VS Code window
		const status = (
			await t.query("vscode.status", { sessionId: session.id })
		).json().result.data;
		expect(status.machineLabel).toBe("Attic");
		await t.mutate("terminal.sessions.kill", { id: session.id });
	});

	test("own colours are listed, added and removed", async () => {
		const t = await setup();
		const list = async () =>
			(await t.query("look.custom.list")).json().result.data;
		expect(await list()).toEqual([]);
		await t.mutate("look.custom.add", { color: "#a1b2c3" });
		await t.mutate("look.custom.add", { color: "#a1b2c3" });
		expect(await list()).toEqual(["#a1b2c3"]);
		const bad = await t.mutate("look.custom.add", { color: "url(x)" });
		expect(bad.statusCode).toBe(400);
		await t.mutate("look.custom.remove", { color: "#a1b2c3" });
		expect(await list()).toEqual([]);
	});

	test("without a session the procedures refuse, and the routes need none", async () => {
		const t = await setup();
		const anon = await t.app.inject({ method: "GET", url: "/trpc/boxes.list" });
		expect(anon.statusCode).toBe(401);
	});

	test("without the feature settings there is no service and no route", async () => {
		const t = await setup(["home"]);
		const res = await t.query("boxes.list");
		expect(res.statusCode).toBe(503);
		const route = await t.app.inject({
			method: "GET",
			url: "/api/boxes/setup/box-0a1b2c3d/script",
		});
		expect(route.statusCode).not.toBe(200);
	});
});

describe.skipIf(!existsSync(agent))(
	"adding and removing a box over HTTP",
	() => {
		test("the command, the script, the release and the proof end with the box online, then remove releases it", async () => {
			const t = await setup();
			const started = await t.mutate(
				"boxes.addStart",
				{ name: "box-2", color: "teal" },
				true,
			);
			expect(started.statusCode).toBe(200);
			const { id, command } = started.json().result.data as {
				id: string;
				command: string;
			};
			const secret = command.split(" ").pop() ?? "";
			const sum = /echo '([0-9a-f]{64}) /.exec(command)?.[1];
			expect(command).toContain(
				`https://neo.test/api/boxes/setup/${id}/script`,
			);

			// what the command does: download, check the checksum
			const script = await t.app.inject({
				method: "GET",
				url: `/api/boxes/setup/${id}/script`,
				remoteAddress: "192.168.1.77",
			});
			expect(script.statusCode).toBe(200);
			expect(createHash("sha256").update(script.body).digest("hex")).toBe(sum);
			expect(script.body).not.toContain(secret);
			expect((await t.query("boxes.addState", { id })).json().result.data).toBe(
				"installing",
			);

			const release = await t.app.inject({
				method: "GET",
				url: `/api/boxes/setup/${id}/release`,
				remoteAddress: "192.168.1.77",
			});
			expect(release.rawPayload.equals(RELEASE_BYTES)).toBe(true);

			// what the script ends with: the proof
			const body = {
				machineId: hashMachineId("machine-of-box-2"),
				port: 22,
				hostKey: HOST_KEY,
			};
			const ready = await t.app.inject({
				method: "POST",
				url: `/api/boxes/setup/${id}/ready`,
				remoteAddress: "192.168.1.77",
				payload: { ...body, hmac: readyHmac(hashSecret(secret), body) },
			});
			expect(ready.statusCode, ready.body).toBe(200);
			expect((await t.query("boxes.addState", { id })).json().result.data).toBe(
				"done",
			);

			let boxes = (await t.query("boxes.list")).json().result.data;
			const added = boxes.find((b: { id: string }) => b.id === id);
			expect(added).toMatchObject({
				name: "box-2",
				address: "192.168.1.77",
				link: "online",
				release: RELEASE,
			});
			expect((await t.query("attention.list")).json().result.data).toEqual([]);

			// the secret reached neither the audit nor any answer
			const audits = JSON.stringify(t.db.select().from(audit).all());
			expect(audits).not.toContain(secret);
			expect(audits).toContain("box.add.start");

			const removed = await t.mutate(
				"boxes.remove",
				{ id, forget: false },
				true,
			);
			expect(removed.json().result.data).toEqual({ released: true });
			boxes = (await t.query("boxes.list")).json().result.data;
			expect(boxes.map((b: { id: string }) => b.id)).toEqual(["local"]);
			// the way in is shut: the setup of that id is gone too
			const after = await t.app.inject({
				method: "GET",
				url: `/api/boxes/setup/${id}/script`,
			});
			expect(after.statusCode).toBe(404);
		}, 30_000);
	},
);

describe.skipIf(!existsSync(agent))("the mock box of the dev loop", () => {
	test("NEO_MOCK_BOX gives one box that is online, with the real agent behind it, and nothing without it", async () => {
		const t = await setup(["settings"], {
			transportFor: undefined,
			mock: { entry: agent },
		});
		let boxes: Array<{ id: string; name: string; link: string }> = [];
		for (let i = 0; i < 100; i++) {
			boxes = (await t.query("boxes.list")).json().result.data;
			if (boxes[1]?.link === "online") break;
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(boxes.map((b) => [b.id, b.name, b.link])).toEqual([
			["local", expect.any(String), "online"],
			["box-00000b02", "box-2", "online"],
		]);
		// its reboot goes through the mock helper, and nothing is raised for it
		const rebooted = await t.mutate(
			"boxes.reboot",
			{ id: "box-00000b02" },
			true,
		);
		expect(rebooted.statusCode).toBe(200);
	}, 30_000);
});

describe.skipIf(!existsSync(agent))("the terminal of the mock box", () => {
	const BOX = "box-00000b02";

	async function online(t: Awaited<ReturnType<typeof setup>>) {
		for (let i = 0; i < 100; i++) {
			const boxes = (await t.query("boxes.list")).json().result.data;
			if (boxes[1]?.link === "online") return;
			await new Promise((r) => setTimeout(r, 50));
		}
		throw new Error("the mock box did not come online");
	}
	const targetIds = async (t: Awaited<ReturnType<typeof setup>>) =>
		(
			(await t.query("terminal.targets.list")).json().result.data as Array<{
				id: string;
				kind: string;
			}>
		).map((x) => `${x.id}:${x.kind}`);

	test("the box is a target, opens a session, and the switch closes and reopens it", async () => {
		const t = await setup(["settings", "terminal"], {
			transportFor: undefined,
			mock: { entry: agent },
		});
		await online(t);
		expect(await targetIds(t)).toEqual(["host:host", `${BOX}:box`]);

		const made = await t.mutate("terminal.sessions.create", { target: BOX });
		expect(made.statusCode, made.body).toBe(200);
		const session = made.json().result.data as { id: string; target: string };
		expect(session.target).toBe(BOX);

		// off: no target, no new session, the session stays in the list
		const off = await t.mutate(
			"boxes.setTerminal",
			{ id: BOX, enabled: false },
			true,
		);
		expect(off.statusCode, off.body).toBe(200);
		expect(off.json().result.data).toEqual({ applied: true });
		expect(await targetIds(t)).toEqual(["host:host"]);
		const refused = await t.mutate("terminal.sessions.create", { target: BOX });
		expect(refused.statusCode).not.toBe(200);
		expect(refused.body).toContain("Unknown target");
		const listed = (await t.query("terminal.sessions.list")).json().result
			.data as Array<{ id: string; state: string }>;
		expect(listed.find((s) => s.id === session.id)?.state).toBe("running");
		// the box itself is still connected
		const view = (await t.query("boxes.list")).json().result.data[1];
		expect(view).toMatchObject({ link: "online", terminalEnabled: false });

		// on again
		const on = await t.mutate(
			"boxes.setTerminal",
			{ id: BOX, enabled: true },
			true,
		);
		expect(on.statusCode, on.body).toBe(200);
		expect(await targetIds(t)).toEqual(["host:host", `${BOX}:box`]);
		const again = await t.mutate("terminal.sessions.create", { target: BOX });
		expect(again.statusCode, again.body).toBe(200);
	}, 30_000);

	test("the switch is audited and the audit holds no key", async () => {
		const t = await setup(["settings", "terminal"], {
			transportFor: undefined,
			mock: { entry: agent },
		});
		await online(t);
		await t.mutate("boxes.setTerminal", { id: BOX, enabled: false }, true);
		const rows = t.db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toContain("box.terminal.off");
		expect(JSON.stringify(rows)).not.toContain("PRIVATE KEY");
	}, 30_000);

	test("a terminal is not offered without the box feature of settings", async () => {
		const t = await setup(["terminal"]);
		expect(await targetIds(t)).toEqual(["host:host"]);
	});
});

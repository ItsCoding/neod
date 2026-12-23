import { createHost } from "@neo/host";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf } from "../test/signin.js";
import { createApp } from "./app.js";
import { createAuth } from "./auth/sessions.js";
import { issueSetupToken } from "./auth/setup-token.js";
import { MOCK_BOX_ID } from "./boxes/mock.js";
import { runMigrations } from "./db/migrate.js";
import { openDb } from "./db/open.js";

// Moving a machine inside the real app on the mock host with the mock second box (`NEO_MOCK_BOX=1`): the router answers, a machine that is
// fit is moved by a job, the original is kept, and the move goes back.

const ORIGIN = "https://neo.test";
const PASSWORD = "correct horse battery";
const T0 = Date.now();

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(extra: string[] = []) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => Date.now() });
	const app = await createApp({
		db,
		auth,
		host: createHost({ NEO_HOST: "mock" }),
		clock: () => Date.now(),
		dataKey: Buffer.alloc(32, 1),
		boxes: { mock: { entry: "unused" } },
		config: {
			origins: [ORIGIN],
			features: ["machines", "settings", ...extra],
			version: "1",
			cookieSecure: "false",
		},
	} as never);
	cleanup.push(async () => {
		await app.close();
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
	const query = async (path: string, input?: unknown) => {
		const r = await app.inject({
			method: "GET",
			url: `/trpc/${path}${input === undefined ? "" : `?input=${encodeURIComponent(JSON.stringify(input))}`}`,
			headers: { cookie },
		});
		return {
			status: r.statusCode,
			data: r.json().result?.data,
			body: r.json(),
		};
	};
	const mutate = async (path: string, input?: unknown, critical = false) => {
		if (critical) {
			const session = auth.validate(cookie, "lan");
			if (!session) throw new Error("no session");
			await auth.confirm(session, PASSWORD, undefined, "10.0.0.5");
		}
		const r = await app.inject({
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
		return {
			status: r.statusCode,
			data: r.json().result?.data,
			body: r.json(),
		};
	};
	await app.ready();
	return { app, query, mutate };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The box the panel lists a machine on, once the list says `want` (the list is read again after an action, not at the same instant). */
async function boxOf(
	t: Awaited<ReturnType<typeof setup>>,
	name: string,
	want: string,
): Promise<string> {
	let box = "";
	for (let i = 0; i < 100 && box !== want; i++) {
		const list = (await t.query("machines.list")).data as {
			name: string;
			box: string | null;
		}[];
		box = list.find((x) => x.name === name)?.box ?? "local";
		if (box !== want) await wait(50);
	}
	return box;
}
const OP = () => crypto.randomUUID();

describe("moving a machine in the app", () => {
	test("the check, the move, the original and the way back on the mock host with the mock box", async () => {
		const t = await setup();
		// the mock box comes online
		for (let i = 0; i < 100; i++) {
			const list = await t.query("boxes.list");
			if (
				list.data?.some(
					(b: { id: string; link: string }) =>
						b.id === MOCK_BOX_ID && b.link === "online",
				)
			)
				break;
			await wait(50);
		}
		const machines = (await t.query("machines.list")).data as {
			name: string;
			box: string | null;
		}[];
		// every machine is listed once: box 1 has its own, box 2 has two of its own
		expect(machines.map((x) => [x.name, x.box ?? "local"]).sort()).toEqual([
			["dev-debian-01", "local"],
			["haos", "local"],
			["media-server", MOCK_BOX_ID],
			["test-lab", MOCK_BOX_ID],
			["win11-desktop", "local"],
		]);
		const name = "haos";

		const checked = await t.query("machines.moveCheck", {
			name,
			to: MOCK_BOX_ID,
		});
		expect(checked.status, JSON.stringify(checked.body).slice(0, 600)).toBe(
			200,
		);
		expect(checked.data.checks.filter((c: { ok: boolean }) => !c.ok)).toEqual(
			[],
		);

		const started = await t.mutate("machines.move", {
			name,
			to: MOCK_BOX_ID,
			backup: false,
			opId: OP(),
		});
		expect(started.status, JSON.stringify(started.body)).toBe(200);
		let state = "";
		for (
			let i = 0;
			i < 200 && state !== "succeeded" && state !== "failed";
			i++
		) {
			await wait(50);
			state = (await t.query("jobs.get", { id: started.data.jobId })).data
				?.state;
		}
		const job = (await t.query("jobs.get", { id: started.data.jobId })).data;
		expect(job.state, job.message).toBe("succeeded");

		const originals = (await t.query("machines.originals")).data;
		expect(originals).toHaveLength(1);
		expect(originals[0]).toMatchObject({
			name,
			fromBox: "local",
			toBox: MOCK_BOX_ID,
			state: "kept",
		});
		expect(await boxOf(t, name, MOCK_BOX_ID)).toBe(MOCK_BOX_ID);
		// the machine's own page says that there is an original, also where the boxes may not be read
		expect((await t.query("machines.get", { name })).data.keptOriginal).toBe(
			true,
		);
		expect(
			(await t.query("machines.get", { name: "win11-desktop" })).data
				.keptOriginal,
		).toBeUndefined();

		const back = await t.mutate(
			"machines.moveBack",
			{ name, opId: OP() },
			true,
		);
		expect(back.status, JSON.stringify(back.body)).toBe(200);
		for (let i = 0; i < 200; i++) {
			await wait(50);
			const s = (await t.query("jobs.get", { id: back.data.jobId })).data
				?.state;
			if (s === "succeeded" || s === "failed") break;
		}
		expect((await t.query("machines.originals")).data).toEqual([]);
		expect(await boxOf(t, name, "local")).toBe("local");
	}, 30_000);
});

describe("terminal access of a machine on the second box", () => {
	test("the app refuses one that is not on the LAN bridge: the machine's cards are read from its box", async () => {
		const t = await setup(["terminal", "terminal.vms"]);
		for (let i = 0; i < 100; i++) {
			const list = await t.query("boxes.list");
			if (list.data?.some((b: { link: string }) => b.link === "online")) break;
			await wait(50);
		}
		const name = "media-server";
		const ran = async (path: string, input: object) => {
			const r = await t.mutate(path, { ...input, opId: crypto.randomUUID() });
			expect(r.status, JSON.stringify(r.body)).toBe(200);
		};
		await ran("machines.power", { name, action: "forceOff" });
		await ran("machines.hardware.update", {
			name,
			patch: { network: { mac: "02:00:00:00:b2:01", source: { kind: "nat" } } },
		});
		await ran("machines.power", { name, action: "start" });
		let message = "";
		for (let i = 0; i < 100 && !message.includes("LAN bridge"); i++) {
			const r = await t.mutate(
				"machines.terminal.enroll",
				{ name, user: "user", password: "not-a-real-password" },
				true,
			);
			message = r.body.error?.message ?? "";
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(message).toContain(
			"media-server has a network card that is not on the LAN bridge",
		);
	});
});

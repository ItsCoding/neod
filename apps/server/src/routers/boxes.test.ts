import { createHost } from "@neo/host";
import { CONFIRM_MESSAGE } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { BoxService } from "../boxes/service.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

// The boxes router with a stand-in service: what it asks of the service, what needs the critical confirmation, what it audits.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const SECRET = "ab".repeat(32);
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const VIEW = {
	id: "box-0a1b2c3d",
	name: "box-2",
	color: "teal",
	address: "192.168.1.20",
	link: "online",
	since: 1,
	reason: null,
	release: "1.0.0",
	memoryBytes: null,
	memoryFreeBytes: null,
	diskBytes: null,
	diskFreeBytes: null,
	threads: null,
	terminalEnabled: true,
	canWake: false,
} as const;

function stub() {
	const calls: Array<[string, ...unknown[]]> = [];
	const service = {
		list: () => [{ ...VIEW, id: "local", name: "neo-host" }, VIEW],
		onChange: () => () => {},
		startAdoption: async (input: unknown, origin: unknown) => {
			calls.push(["startAdoption", input, origin]);
			return {
				id: "box-0a1b2c3d",
				command: `curl -fsS x && sudo bash neo-setup.sh ${SECRET}`,
				expiresAt: T0 + 1800_000,
			};
		},
		adoptionState: (id: string) => {
			calls.push(["adoptionState", id]);
			return "waiting";
		},
		adoption: {
			cancel: (id: string) => {
				calls.push(["cancel", id]);
			},
		},
		rename: (id: string, input: unknown) => {
			calls.push(["rename", id, input]);
		},
		remove: async (id: string, o: unknown) => {
			calls.push(["remove", id, o]);
			return { released: true };
		},
		reboot: async (id: string) => {
			calls.push(["reboot", id]);
		},
		shutdown: async (id: string) => {
			calls.push(["shutdown", id]);
		},
		setTerminal: async (id: string, enabled: boolean) => {
			calls.push(["setTerminal", id, enabled]);
			return { applied: enabled };
		},
		wake: async (id: string) => {
			calls.push(["wake", id]);
		},
		retryUpdate: (id: string) => {
			calls.push(["retryUpdate", id]);
		},
	} as unknown as BoxService;
	return { service, calls };
}

async function setup(withService = true, more: object = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const { service, calls } = stub();
	const csrf = createCsrf(db, T0);
	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [],
				features: ["settings"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		metrics: {},
		services: { ...(withService ? { boxes: service } : {}), ...more },
		session,
		ip: "127.0.0.1",
		origin: "https://192.168.1.10",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => T0),
		userAgent: undefined,
		csrfHeader: csrf.token(session.id),
		secureCookie: false,
		requireHttp: () => {},
		setCookie: () => {},
	} as unknown as Context;
	cleanup.push(() => db.$client.close());
	return {
		db,
		calls,
		caller: appRouter.createCaller(ctx),
		confirm: () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5"),
		rows: () => db.select().from(audit).all(),
	};
}

describe("boxes.remove with Memory on", () => {
	test("takes the box's access away", async () => {
		const forgotten: string[] = [];
		const t = await setup(true, {
			memory: {
				machines: { forget: (target: string) => forgotten.push(target) },
			},
		});
		await t.confirm();
		await t.caller.boxes.remove({ id: "box-0a1b2c3d", forget: false });
		expect(forgotten).toEqual(["box-0a1b2c3d"]);
	});
});

describe("boxes.list", () => {
	test("is the service's list, this server first", async () => {
		const t = await setup();
		const list = await t.caller.boxes.list();
		expect(list.map((b) => b.id)).toEqual(["local", "box-0a1b2c3d"]);
	});

	test("without the service it says so", async () => {
		const t = await setup(false);
		await expect(t.caller.boxes.list()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
	});
});

describe("the critical calls", () => {
	test.each([
		[
			"addStart",
			(t: Awaited<ReturnType<typeof setup>>) =>
				t.caller.boxes.addStart({ name: "box-2", color: "teal" }),
		],
		[
			"remove",
			(t: Awaited<ReturnType<typeof setup>>) =>
				t.caller.boxes.remove({ id: "box-0a1b2c3d", forget: false }),
		],
		[
			"reboot",
			(t: Awaited<ReturnType<typeof setup>>) =>
				t.caller.boxes.reboot({ id: "box-0a1b2c3d" }),
		],
		[
			"shutdown",
			(t: Awaited<ReturnType<typeof setup>>) =>
				t.caller.boxes.shutdown({ id: "box-0a1b2c3d" }),
		],
		[
			"setTerminal on",
			(t: Awaited<ReturnType<typeof setup>>) =>
				t.caller.boxes.setTerminal({ id: "box-0a1b2c3d", enabled: true }),
		],
		[
			"setTerminal off",
			(t: Awaited<ReturnType<typeof setup>>) =>
				t.caller.boxes.setTerminal({ id: "box-0a1b2c3d", enabled: false }),
		],
	])(
		"%s needs the confirmation, and one confirmation lets one call through",
		async (_name, run) => {
			const t = await setup();
			await expect(run(t)).rejects.toThrow(CONFIRM_MESSAGE);
			expect(t.calls).toEqual([]);
			await t.confirm();
			await run(t);
			expect(t.calls).toHaveLength(1);
			await expect(run(t)).rejects.toThrow(CONFIRM_MESSAGE);
			expect(t.calls).toHaveLength(1);
		},
	);

	test("the rest need no confirmation", async () => {
		const t = await setup();
		await t.caller.boxes.rename({
			id: "box-0a1b2c3d",
			name: "garage",
			color: "red",
		});
		await t.caller.boxes.wake({ id: "box-0a1b2c3d" });
		await t.caller.boxes.updateRetry({ id: "box-0a1b2c3d" });
		await t.caller.boxes.addCancel({ id: "box-0a1b2c3d" });
		expect(await t.caller.boxes.addState({ id: "box-0a1b2c3d" })).toBe(
			"waiting",
		);
		expect(t.calls.map((c) => c[0])).toEqual([
			"rename",
			"wake",
			"retryUpdate",
			"cancel",
			"adoptionState",
		]);
		// "Try again" is audited under the box's name
		expect(t.rows().map((r) => r.action)).toContain("box.update.retry");
	});
});

describe("the calls", () => {
	test("addStart hands the page's origin to the service and returns the command once", async () => {
		const t = await setup();
		await t.confirm();
		const result = await t.caller.boxes.addStart({
			name: "box-2",
			color: "teal",
		});
		expect(result.command).toContain(SECRET);
		expect(t.calls[0]).toEqual([
			"startAdoption",
			{ name: "box-2", color: "teal" },
			"https://192.168.1.10",
		]);
	});

	test("remove passes forget and returns whether the box let go", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t.caller.boxes.remove({ id: "box-0a1b2c3d", forget: true }),
		).resolves.toEqual({ released: true });
		expect(t.calls[0]).toEqual(["remove", "box-0a1b2c3d", { forget: true }]);
	});

	test("setTerminal passes the switch on and says whether the box did it", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t.caller.boxes.setTerminal({ id: "box-0a1b2c3d", enabled: false }),
		).resolves.toEqual({ applied: false });
		expect(t.calls[0]).toEqual(["setTerminal", "box-0a1b2c3d", false]);
		await t.confirm();
		await t.caller.boxes.setTerminal({ id: "box-0a1b2c3d", enabled: true });
		expect(t.rows().map((r) => r.action)).toEqual(
			expect.arrayContaining(["box.terminal.off", "box.terminal.on"]),
		);
		// the box, not a key or an address, is what the audit names
		expect(JSON.stringify(t.rows())).not.toContain("192.168.1.20");
	});

	test("setTerminal takes a box id and a boolean, nothing else", async () => {
		const t = await setup();
		await t.confirm();
		await expect(
			t.caller.boxes.setTerminal({
				id: "../etc",
				enabled: true,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await t.confirm();
		await expect(
			t.caller.boxes.setTerminal({
				id: "box-0a1b2c3d",
				enabled: "yes" as unknown as boolean,
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(t.calls).toEqual([]);
	});

	test("refuses input that is not a box id, a name or a colour", async () => {
		const t = await setup();
		await expect(
			t.caller.boxes.rename({ id: "../etc", name: "x", color: "red" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.boxes.rename({
				id: "box-0a1b2c3d",
				name: "local",
				color: "red",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await expect(
			t.caller.boxes.rename({
				id: "box-0a1b2c3d",
				name: "x",
				color: "chartreuse" as "red",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		expect(t.calls).toEqual([]);
	});
});

describe("the audit", () => {
	test("names what was done and to which box, and never holds the command or its secret", async () => {
		const t = await setup();
		await t.confirm();
		await t.caller.boxes.addStart({ name: "box-2", color: "teal" });
		await t.caller.boxes.rename({
			id: "box-0a1b2c3d",
			name: "garage",
			color: "red",
		});
		await t.confirm();
		await t.caller.boxes.remove({ id: "box-0a1b2c3d", forget: false });
		const rows = t.rows();
		expect(rows.map((r) => r.action)).toEqual(
			expect.arrayContaining(["box.add.start", "box.rename", "box.remove"]),
		);
		const text = JSON.stringify(rows);
		expect(text).not.toContain(SECRET);
		expect(text).not.toContain("neo-setup.sh");
		expect(rows.find((r) => r.action === "box.remove")).toMatchObject({
			target: "box-2",
			detail: expect.objectContaining({ forget: false, released: true }),
		});
	});
});

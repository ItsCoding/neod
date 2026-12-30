import { createHost } from "@neo/host";
import { CONFIRM_MESSAGE, NeoError, type PowerRun } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../../test/signin.js";
import { createAuth } from "../../auth/sessions.js";
import { issueSetupToken } from "../../auth/setup-token.js";
import type { Context } from "../../context.js";
import { createCsrf } from "../../csrf.js";
import { runMigrations } from "../../db/migrate.js";
import { openDb } from "../../db/open.js";
import { audit } from "../../db/schema.js";
import type { HostOps } from "../../hostops/wire.js";
import { createRefusalAudit } from "../../terminal/ws.js";
import { appRouter } from "../index.js";
import { opsRouter } from "./index.js";

// The procedures over a stand-in of the service: who may call them, in which order a refusal and the password come, what is audited.

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const TWO = "box-0a1b2c3d";
const ID = "11111111-1111-4111-8111-111111111111";
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const RUN: PowerRun = {
	id: ID,
	box: "local",
	name: "neo-host",
	action: "reboot",
	phase: "jobs",
	state: "running",
	startedAt: T0,
	endedAt: null,
	text: "Getting ready.",
	stopped: { count: 0, names: [] },
	canCancel: true,
	canForce: false,
	canStartAgain: false,
};

function stub() {
	const calls: string[] = [];
	const state = { refuse: null as NeoError | null, days: 365 };
	const look = (what: string) => {
		calls.push(what);
		if (state.refuse) throw state.refuse;
	};
	const ops = {
		power: {
			check: async () => look("check"),
			checkDirect: async (box: string, action: string) =>
				look(`checkDirect ${box} ${action}`),
			direct: async (
				box: string,
				_action: string,
				_who: unknown,
				order: () => Promise<void>,
			) => {
				calls.push(`direct ${box}`);
				await order();
			},
			start: async () => {
				calls.push("start");
				return RUN;
			},
			status: () => ({ run: RUN, expected: [] }),
			cancel: () => calls.push("cancel"),
		},
		services: {
			restart: async (box: string, service: string) => {
				look(`restart ${box} ${service}`);
				return {
					id: ID,
					box,
					service,
					requestedAt: T0,
					state: "requested",
					finishedAt: null,
					message: null,
				};
			},
		},
		audit: {
			export: () => ({
				filename: "neod-audit.csv",
				text: "x",
				rows: 1,
				more: false,
				left: 0,
			}),
		},
		retention: {
			get: () => ({ days: state.days }),
			state: () => ({ days: state.days, from: null, due: 0 }),
			set: ({ days }: { days: number }) => {
				state.days = days;
			},
		},
	} as unknown as HostOps;
	return { ops, calls, state };
}

async function setup(as: Partial<Context> = {}) {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const { ops, calls, state } = stub();
	const csrf = createCsrf(db, T0);
	const ctx = {
		deps: {
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: { origins: [], features: ["settings", "updates"] },
		},
		csrf,
		services: {
			ops,
			boxes: {
				list: () => [{ id: TWO, name: "box-2" }],
				reboot: async (id: string) => void calls.push(`reboot ${id}`),
				shutdown: async (id: string) => void calls.push(`shutdown ${id}`),
			},
			updates: { apt: { reboot: async () => void calls.push("apt reboot") } },
		},
		session,
		ip: "127.0.0.1",
		origin: "https://192.168.1.10",
		network: "lan",
		peer: "127.0.0.1",
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => T0),
		csrfHeader: csrf.token(session.id),
		secureCookie: false,
		requireHttp: () => {},
		setCookie: () => {},
		...as,
	} as unknown as Context;
	cleanup.push(() => db.$client.close());
	return {
		calls,
		state,
		caller: appRouter.createCaller(ctx),
		confirm: () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5"),
		rows: () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((row) => /^(?:ops|box|updates|audit)\./.test(row.action)),
	};
}

const START = {
	box: "local",
	action: "reboot",
	confirmName: "neo-host",
	acks: [] as never[],
} as const;

/** Every procedure of the router, by its path below `ops`. */
const PATHS = Object.keys(
	(opsRouter as unknown as { _def: { procedures: object } })._def.procedures,
);

test.each(PATHS)(
	"ops.%s is not for an API token and not for the Assistant",
	async (path) => {
		for (const as of [
			{ apiToken: { id: "t1", name: "mac" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const { caller, calls } = await setup(as as Partial<Context>);
			let call: unknown = caller.ops;
			for (const part of path.split("."))
				call = (call as Record<string, unknown>)[part];
			await expect(
				(call as (input: object) => Promise<unknown>)({}),
			).rejects.toMatchObject({ message: CONFIRM_MESSAGE });
			expect(calls).toEqual([]);
		}
	},
);

describe("the start of a restart", () => {
	test("asks for the password, on the home network too", async () => {
		const t = await setup();
		await expect(t.caller.ops.power.start(START)).rejects.toMatchObject({
			message: CONFIRM_MESSAGE,
		});
		expect(t.calls).toEqual(["check"]);
		await t.confirm();
		await expect(t.caller.ops.power.start(START)).resolves.toEqual(RUN);
		expect(t.calls).toEqual(["check", "check", "start"]);
	});

	test("what is refused uses no confirmation up", async () => {
		const t = await setup();
		await t.confirm();
		t.state.refuse = new NeoError("CONFLICT", "A backup is being restored.");
		await expect(t.caller.ops.power.start(START)).rejects.toThrow(
			"A backup is being restored.",
		);
		t.state.refuse = null;
		await expect(t.caller.ops.power.start(START)).resolves.toEqual(RUN);
	});
});

describe("the older ways to the same", () => {
	const WAYS = [
		[
			"Updates",
			(c: Awaited<ReturnType<typeof setup>>["caller"]) =>
				c.updates.apt.reboot({ confirm: "reboot" }),
			["checkDirect local reboot", "direct local", "apt reboot"],
		],
		[
			"a box, restart",
			(c: Awaited<ReturnType<typeof setup>>["caller"]) =>
				c.boxes.reboot({ id: TWO }),
			[`checkDirect ${TWO} reboot`, `direct ${TWO}`, `reboot ${TWO}`],
		],
		[
			"a box, switch-off",
			(c: Awaited<ReturnType<typeof setup>>["caller"]) =>
				c.boxes.shutdown({ id: TWO }),
			[`checkDirect ${TWO} poweroff`, `direct ${TWO}`, `shutdown ${TWO}`],
		],
	] as const;

	test.each(WAYS)(
		"%s: the same look, then the password",
		async (_, ask, all) => {
			const t = await setup();
			await expect(ask(t.caller)).rejects.toMatchObject({
				message: CONFIRM_MESSAGE,
			});
			expect(t.calls).toEqual([all[0]]);
			await t.confirm();
			t.state.refuse = new NeoError("CONFLICT", "A machine is being restored.");
			await expect(ask(t.caller)).rejects.toThrow(
				"A machine is being restored.",
			);
			t.state.refuse = null;
			t.calls.length = 0;
			await ask(t.caller);
			expect(t.calls).toEqual(all);
		},
	);
});

test("a restart of a service needs no password, and is audited with its box, refused or not", async () => {
	const t = await setup();
	await t.caller.ops.services.restart({ box: TWO, service: "tailscaled" });
	t.state.refuse = new NeoError("CONFLICT", "Packages are being installed");
	await expect(
		t.caller.ops.services.restart({ box: "local", service: "caddy" }),
	).rejects.toThrow();
	expect(
		t.rows().map(({ action, target, box, detail }) => ({
			action,
			target,
			box,
			detail,
		})),
	).toEqual([
		{
			action: "ops.service.restart",
			target: "tailscaled",
			box: TWO,
			detail: {},
		},
		{
			action: "ops.service.restart",
			target: "caddy",
			box: null,
			detail: { failed: "Packages are being installed" },
		},
	]);
});

test("a copy of the list is audited, without what was searched for", async () => {
	const t = await setup();
	await t.caller.ops.audit.export({
		filter: { search: "maple", failures: true },
		format: "csv",
	});
	expect(t.rows()).toMatchObject([
		{
			action: "ops.audit.export",
			detail: { rows: 1, filter: { failures: true }, searched: true },
		},
	]);
	expect(JSON.stringify(t.rows())).not.toContain("maple");
});

test("keeping the list for longer is free, for less it takes the password", async () => {
	const t = await setup();
	await t.caller.ops.audit.retention.set({ days: 730 });
	await expect(
		t.caller.ops.audit.retention.set({ days: 90 }),
	).rejects.toMatchObject({ message: CONFIRM_MESSAGE });
	expect(t.state.days).toBe(730);
	await t.confirm();
	await t.caller.ops.audit.retention.set({ days: 90 });
	expect(t.state.days).toBe(90);
	expect(t.rows().map((row) => [row.target, row.detail])).toEqual([
		["730 days", { before: 365 }],
		["90 days", { before: 730 }],
	]);
});

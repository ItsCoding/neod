import { createHost } from "@neo/host";
import {
	APPROVAL_TOO_SOON,
	APPROVE_NOT_HERE,
	CONFIRM_MESSAGE,
	type Network,
	NOT_APPROVED_BROWSER,
} from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { knownDevice, sessionCookieOf, sessionOn } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createRequests } from "../auth/requests.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appRouter } from "./index.js";

// Approving a new browser from an approved device: who may, from where, with what, and that the code reaches none of them.

const PASSWORD = "correct horse battery";
const T0 = 1_800_000_000_000;
const MINUTE = 60_000;
const ORIGIN = "https://neo.test";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A policy where every network signs in, and Settings is view only on Tailscale and hidden from the internet. */
function openPolicy() {
	const policy = structuredClone(PRESET);
	policy.signin.internet = {
		...policy.signin.internet,
		allowed: true,
		newDevices: "cli",
	};
	policy.levels.settings = {
		lan: "full",
		tailscale: "view",
		internet: "hidden",
	};
	return policy;
}

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	cleanup.push(() => {
		db.$client.close();
	});
	const clock = { now: T0 };
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	writePolicy(db, openPolicy(), "owner", T0);

	/** The context of a request with a session of an approved browser on `network`. */
	const context = (
		network: Network = "lan",
		over: Record<string, unknown> = {},
	) => {
		const made = sessionOn(db, network, clock.now);
		const session = auth.validate(made.cookie, network);
		if (!session) throw new Error("no session");
		return {
			session,
			ip: "192.168.1.20",
			network,
			peer: "127.0.0.1",
			deps: { db, auth, clock: () => clock.now },
			services: {},
			csrf: { valid: () => true, token: () => "token" },
			csrfHeader: "token",
			requireHttp: () => {},
			setCookie: () => {},
			...over,
		} as unknown as Context & { session: NonNullable<Context["session"]> };
	};
	const callerOf = (ctx: Context) => appRouter.createCaller(ctx);
	/** A browser at `n` asks on the home network. */
	const ask = (n = 1) =>
		auth.devices.startApproval({
			deviceName: "Chrome on Windows",
			network: "lan",
			ip: `192.168.1.${100 + n}`,
			via: "button",
			devices: true,
			method: "password",
		});
	/** An approved browser on `network` with its caller, confirmed with the password when asked. */
	const approver = async (network: Network = "lan", confirm = true) => {
		const ctx = context(network);
		const call = callerOf(ctx);
		if (confirm) await call.auth.confirm({ password: PASSWORD });
		return { ctx, call };
	};
	return { db, auth, clock, context, callerOf, ask, approver };
}

const wrongFor = (code: string) => (code === "222222" ? "333333" : "222222");

/** Every call of the feature, as an approved browser makes it. */
const calls = (
	call: ReturnType<typeof appRouter.createCaller>,
	id: string,
	code: string,
) => ({
	waiting: () => call.approvals.waiting(),
	watch: () =>
		call.approvals.watch().then((s) => s[Symbol.asyncIterator]().next()),
	approve: () => call.approvals.approve({ id, code }),
	refuse: () => call.approvals.refuse({ id }),
	history: () => call.approvals.history(),
	note: () => call.approvals.note(),
	dismissNote: () => call.approvals.dismissNote(),
});

describe("who may see and answer a waiting browser", () => {
	test("an API token, the Assistant and its tools may not", async () => {
		const t = await setup();
		const asked = t.ask();
		const plain = t.context();
		const others = {
			"API token": t.context("lan", {
				session: { ...plain.session, tokenId: "t1" },
				apiToken: { id: "t1", ceiling: "control" },
				services: { apiTokens: { isActive: () => true } },
			}),
			Assistant: t.context("lan", { assistant: { chatId: "c1" } }),
		};
		for (const [who, ctx] of Object.entries(others))
			for (const [name, run] of Object.entries(
				calls(t.callerOf(ctx), asked.id, asked.code),
			))
				await expect(run(), `${who} ${name}`).rejects.toMatchObject({
					code: "FORBIDDEN",
				});
		expect(t.auth.devices.waiting()).toHaveLength(1);
	});

	test("a signed-out caller may not", async () => {
		const t = await setup();
		const asked = t.ask();
		const ctx = t.context("lan", { session: null });
		for (const [name, run] of Object.entries(
			calls(t.callerOf(ctx), asked.id, asked.code),
		))
			await expect(run(), name).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
	});

	test("a session whose device was revoked, or is not known, may not, even while the session is still held", async () => {
		const t = await setup();
		const asked = t.ask();
		const held = { ...t.auth, isActive: () => true };
		const revoked = t.context("lan");
		t.auth.devices.revoke(revoked.session.deviceId);
		const unknown = t.context("lan");
		for (const ctx of [
			revoked,
			{ ...unknown, session: { ...unknown.session, deviceId: "nobody" } },
		]) {
			const call = t.callerOf({
				...ctx,
				deps: { ...ctx.deps, auth: held },
			} as Context);
			for (const [name, run] of Object.entries(
				calls(call, asked.id, asked.code),
			))
				await expect(run(), name).rejects.toThrow(NOT_APPROVED_BROWSER);
		}
		expect(t.auth.devices.waiting()).toHaveLength(1);
	});
});

describe("from where", () => {
	test.each(["lan", "tailscale"] as const)(
		"approves from %s, also where Settings is view only",
		async (network) => {
			const t = await setup();
			const asked = t.ask();
			const me = await t.approver(network);
			expect((await me.call.approvals.waiting()).canApprove).toBe(true);
			expect(
				await me.call.approvals.approve({ id: asked.id, code: asked.code }),
			).toEqual({ outcome: "approved" });
		},
	);

	test("from the internet it only refuses, also where Settings is hidden", async () => {
		const t = await setup();
		const asked = t.ask();
		const me = await t.approver("internet", false);
		// a confirmation would not help: the network decides
		t.db.$client
			.prepare("update session set critical_at = ? where id = ?")
			.run(T0, me.ctx.session.id);
		const view = await me.call.approvals.waiting();
		expect(view).toMatchObject({ canApprove: false });
		expect(view.requests).toHaveLength(1);
		await expect(
			me.call.approvals.approve({ id: asked.id, code: asked.code }),
		).rejects.toThrow(APPROVE_NOT_HERE);
		expect(t.auth.devices.waiting()).toHaveLength(1);
		expect(await me.call.approvals.refuse({ id: asked.id })).toEqual({
			outcome: "refused",
			method: "password",
		});
	});

	test("the other changes to Settings stay closed on a view only network", async () => {
		const t = await setup();
		const me = await t.approver("tailscale", false);
		await expect(me.call.approvals.dismissNote()).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		await expect(me.call.approvals.history()).resolves.toEqual([]);
	});

	test("refusing needs no password, from any network", async () => {
		const t = await setup();
		for (const [n, network] of (
			["lan", "tailscale", "internet"] as const
		).entries()) {
			const asked = t.ask(n);
			const me = await t.approver(network, false);
			expect(await me.call.approvals.refuse({ id: asked.id })).toEqual({
				outcome: "refused",
				method: "password",
			});
		}
	});
});

describe("the fresh confirmation", () => {
	test("is asked for, and spent only by the approval that succeeds", async () => {
		const t = await setup();
		const asked = t.ask();
		const me = await t.approver("lan", false);
		const approve = (code: string) =>
			me.call.approvals.approve({ id: asked.id, code });
		await expect(approve(asked.code)).rejects.toThrow(CONFIRM_MESSAGE);
		await me.call.auth.confirm({ password: PASSWORD });
		expect(await approve(wrongFor(asked.code))).toEqual({
			outcome: "wrong-code",
			triesLeft: 2,
		});
		expect(await approve(asked.code)).toEqual({ outcome: "approved" });
		expect(() => t.auth.consumeCritical(me.ctx.session)).toThrow(
			CONFIRM_MESSAGE,
		);
		const next = t.ask(2);
		await expect(
			me.call.approvals.approve({ id: next.id, code: next.code }),
		).rejects.toThrow(CONFIRM_MESSAGE);
	});

	test("after a wrong code serves that request only, and no other critical call", async () => {
		const t = await setup();
		const first = t.ask(1);
		const second = t.ask(2);
		const me = await t.approver();
		await me.call.approvals.approve({
			id: first.id,
			code: wrongFor(first.code),
		});
		expect(() => t.auth.consumeCritical(me.ctx.session)).toThrow(
			CONFIRM_MESSAGE,
		);
		await expect(
			me.call.approvals.approve({ id: second.id, code: second.code }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(
			await me.call.approvals.approve({ id: first.id, code: first.code }),
		).toEqual({ outcome: "approved" });
	});

	test("runs out after two minutes, also after a wrong code", async () => {
		const t = await setup();
		const asked = t.ask();
		const me = await t.approver();
		await me.call.approvals.approve({
			id: asked.id,
			code: wrongFor(asked.code),
		});
		t.clock.now = T0 + 2 * MINUTE + 1;
		await expect(
			me.call.approvals.approve({ id: asked.id, code: asked.code }),
		).rejects.toThrow(CONFIRM_MESSAGE);
	});

	test("belongs to the session that made it", async () => {
		const t = await setup();
		const asked = t.ask();
		await t.approver();
		const other = await t.approver("lan", false);
		await expect(
			other.call.approvals.approve({ id: asked.id, code: asked.code }),
		).rejects.toThrow(CONFIRM_MESSAGE);
	});
});

describe("the code", () => {
	test("is in no answer to an approved device, no audit row, no error and no attention item", async () => {
		const t = await setup();
		const asked = t.ask();
		const me = await t.approver("lan", false);
		const said: unknown[] = [];
		const answer = async (run: () => Promise<unknown>) => {
			try {
				said.push(await run());
			} catch (error) {
				said.push(String(error), (error as Error).stack, error);
			}
		};
		// refused for want of a confirmation, then with one
		await answer(() =>
			me.call.approvals.approve({ id: asked.id, code: wrongFor(asked.code) }),
		);
		await me.call.auth.confirm({ password: PASSWORD });
		await answer(() => me.call.approvals.waiting());
		await answer(() => me.call.attention.list());
		await answer(() =>
			me.call.approvals.approve({ id: asked.id, code: "x".repeat(40) }),
		);
		await answer(() =>
			me.call.approvals.approve({ id: asked.id, code: wrongFor(asked.code) }),
		);
		await answer(() => me.call.approvals.history());
		await answer(() =>
			me.call.approvals.approve({ id: asked.id, code: asked.code }),
		);
		await answer(() =>
			me.call.approvals.approve({ id: asked.id, code: asked.code }),
		);
		await answer(() => me.call.approvals.refuse({ id: asked.id }));
		await answer(() => me.call.approvals.waiting());
		await answer(() => me.call.approvals.history());
		await answer(() => me.call.devices.list());
		const everything = JSON.stringify([
			said,
			t.db.$client.prepare("select * from audit").all(),
		]).toLowerCase();
		expect(everything).not.toContain(asked.code);
		expect(everything).not.toContain(asked.challenge.toLowerCase());
		expect(
			t.db.$client.prepare("select code from login_request").pluck().all(),
		).toEqual([""]);
	});

	test("is in no log line of the server, whatever the call did with it", async () => {
		const db = openDb(":memory:");
		runMigrations(db);
		const auth = createAuth(db, { now: () => T0 });
		await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
		const lines: string[] = [];
		const app = await createApp({
			db,
			auth,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => T0,
			config: {
				origins: [ORIGIN],
				features: ["home"],
				version: "9.9.9",
				cookieSecure: "false",
			},
			logger: { stream: { write: (line: string) => lines.push(line) } },
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		const headers = {
			origin: ORIGIN,
			"content-type": "application/json",
		};
		const login = await app.inject({
			method: "POST",
			url: "/trpc/auth.login",
			headers: { ...headers, cookie: knownDevice(auth) },
			payload: JSON.stringify({ password: PASSWORD }),
		});
		const cookie = sessionCookieOf(login.headers["set-cookie"]) as string;
		const csrf = login.json().result.data.csrfToken as string;
		const post = (path: string, input: unknown) =>
			app.inject({
				method: "POST",
				url: `/trpc/${path}`,
				headers: { ...headers, cookie, "x-neo-csrf": csrf },
				payload: JSON.stringify(input),
			});
		const asked = auth.devices.startApproval({
			deviceName: "Chrome on Windows",
			network: "lan",
			ip: "192.168.1.101",
			via: "button",
			devices: true,
			method: "password",
		});
		const bodies = [
			await post("approvals.approve", { id: asked.id, code: asked.code }),
			await post("auth.confirm", { password: PASSWORD }),
			await post("approvals.approve", {
				id: asked.id,
				code: `${asked.code}${"x".repeat(40)}`,
			}),
			await post("approvals.approve", { id: asked.id, code: asked.code }),
		].map((res) => res.body);
		expect(lines.length).toBeGreaterThan(0);
		expect(bodies.at(-1)).toContain("approved");
		expect([...lines, ...bodies].join("\n").toLowerCase()).not.toContain(
			asked.code,
		);
	});
});

describe("needs attention", () => {
	test("says a browser is waiting to the panel only", async () => {
		const t = await setup();
		t.ask();
		const me = await t.approver();
		const ids = async (ctx: Context) =>
			(await t.callerOf(ctx).attention.list())
				.map((item) => item.id)
				.filter((id) => id.startsWith("signin-browser"));
		expect(await ids(me.ctx)).toEqual(["signin-browser-waiting"]);
		const id = t.auth.devices.waiting()[0]?.id as string;
		expect(await me.call.attention.list()).toContainEqual({
			id: "signin-browser-waiting",
			level: "warn",
			title: "A new browser is waiting",
			detail:
				"Chrome on Windows, home network. Approve it only if you can see its screen yourself.",
			href: `/?approve=${id}`,
		});
		expect(
			await ids(t.context("lan", { assistant: { chatId: "c1" } })),
		).toEqual([]);
		const plain = t.context();
		expect(
			await ids(
				t.context("lan", {
					session: { ...plain.session, tokenId: "t1" },
					apiToken: { id: "t1", ceiling: "control" },
					services: { apiTokens: { isActive: () => true } },
				}),
			),
		).toEqual([]);
	});

	test("counts the waiting ones, and goes when they are answered", async () => {
		const t = await setup();
		const first = t.ask(1);
		const second = t.ask(2);
		const me = await t.approver("lan", false);
		const titles = async () =>
			(await me.call.attention.list()).map((item) => item.title);
		expect(await titles()).toContain("2 browsers are waiting");
		await me.call.approvals.refuse({ id: first.id });
		await me.call.approvals.refuse({ id: second.id });
		expect(await titles()).not.toContain("A new browser is waiting");
	});
});

describe("live updates", () => {
	test("the list comes now and again when a browser starts to wait or is answered", async () => {
		const t = await setup();
		const controller = new AbortController();
		const ctx = t.context();
		const stream = await appRouter
			.createCaller(ctx, { signal: controller.signal })
			.approvals.watch();
		const feed = stream[Symbol.asyncIterator]();
		cleanup.push(async () => {
			controller.abort();
			await feed.return?.(undefined);
		});
		expect((await feed.next()).value).toMatchObject({ requests: [] });
		const next = feed.next();
		const asked = t.ask();
		expect((await next).value).toMatchObject({
			requests: [{ id: asked.id }],
		});
		const after = feed.next();
		t.auth.devices.approve("cli", asked.code);
		expect((await after).value).toMatchObject({
			requests: [],
			answered: [
				{
					id: asked.id,
					outcome: "approved",
					answeredBy: { via: "cli", device: null },
				},
			],
		});
	});

	test("needs attention drops a browser soon after another process answered it", async () => {
		const t = await setup();
		const asked = t.ask();
		const controller = new AbortController();
		const stream = await appRouter
			.createCaller(t.context(), { signal: controller.signal })
			.attention.watch();
		const feed = stream[Symbol.asyncIterator]();
		cleanup.push(async () => {
			controller.abort();
			await feed.return?.(undefined);
		});
		const ids = (value: unknown) =>
			(value as { id: string }[]).map((item) => item.id);
		expect(ids((await feed.next()).value)).toContain("signin-browser-waiting");
		const next = feed.next();
		// the command at the server: nothing in this process is told
		createRequests(t.db, () => T0).approve("cli", asked.code);
		expect(ids((await next).value)).not.toContain("signin-browser-waiting");
	}, 10_000);

	test("a write that fails while needs attention looks by itself is logged, and ends nothing", async () => {
		const t = await setup();
		t.ask();
		const controller = new AbortController();
		const failed: string[] = [];
		const ctx = t.context("lan", {
			services: {
				failure: (what: string, error: unknown) =>
					failed.push(`${what}: ${(error as Error).name}`),
			},
		});
		const stream = await appRouter
			.createCaller(ctx, { signal: controller.signal })
			.attention.watch();
		const feed = stream[Symbol.asyncIterator]();
		cleanup.push(async () => {
			controller.abort();
			await feed.return?.(undefined);
		});
		await feed.next();
		const next = feed.next();
		next.catch(() => {});
		// the request runs out, and writing that down fails
		t.db.$client.exec(
			"create trigger full before update on login_request begin select raise(abort, 'database or disk is full'); end",
		);
		t.clock.now += 6 * MINUTE;
		await expect
			.poll(() => failed[0], { timeout: 6_000 })
			.toBe("looking for the browsers that wait failed: SqliteError");
		t.db.$client.exec("drop trigger full");
	}, 10_000);

	test("ends for a session whose device is revoked", async () => {
		const t = await setup();
		const controller = new AbortController();
		cleanup.push(() => controller.abort());
		const ctx = t.context();
		const stream = await appRouter
			.createCaller(ctx, { signal: controller.signal })
			.approvals.watch();
		const feed = stream[Symbol.asyncIterator]();
		await feed.next();
		const next = feed.next();
		t.auth.devices.revoke(ctx.session.deviceId);
		t.ask();
		await expect(next).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
	});

	test("ends without a word when only the session ends: the page's own calls draw the lock", async () => {
		const t = await setup();
		const controller = new AbortController();
		cleanup.push(() => controller.abort());
		const ctx = t.context();
		const stream = await appRouter
			.createCaller(ctx, { signal: controller.signal })
			.approvals.watch();
		const feed = stream[Symbol.asyncIterator]();
		await feed.next();
		const next = feed.next();
		t.auth.revoke(ctx.session.id);
		t.ask();
		await expect(next).resolves.toMatchObject({ done: true });
	});
});

describe("a network on which Settings is hidden", () => {
	const hide = (t: Awaited<ReturnType<typeof setup>>) => {
		const policy = openPolicy();
		policy.levels.settings.tailscale = "hidden";
		writePolicy(t.db, policy, "owner", T0);
	};

	test("only refuses there, also over Tailscale", async () => {
		const t = await setup();
		const asked = t.ask();
		const away = await t.approver("tailscale");
		hide(t);
		expect(await away.call.approvals.waiting()).toMatchObject({
			canApprove: false,
			here: "tailscale",
			requests: [{ id: asked.id }],
		});
		await expect(
			away.call.approvals.approve({ id: asked.id, code: asked.code }),
		).rejects.toMatchObject({ message: APPROVE_NOT_HERE });
		expect(
			(await away.call.attention.list()).map((item) => item.detail),
		).toContain(
			"Chrome on Windows, home network. You cannot approve it from this network, but you can refuse it here.",
		);
		expect(await away.call.approvals.refuse({ id: asked.id })).toMatchObject({
			outcome: "refused",
		});
	});
});

describe("the note after the update", () => {
	test("shows until it is dismissed, and says whether a message can reach a device", async () => {
		const t = await setup();
		t.db.$client.exec(
			"insert or replace into setting (key, value, updated_at) values ('signin.devicesNote', 'true', 1)",
		);
		const me = await t.approver("lan", false);
		expect(await me.call.approvals.note()).toEqual({
			show: true,
			pushDevices: 0,
		});
		await me.call.approvals.dismissNote();
		expect(await me.call.approvals.note()).toEqual({
			show: false,
			pushDevices: 0,
		});
	});
});

describe("from the waiting page to the list", () => {
	const SAFARI =
		"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";

	test("a browser signs in once a device approves it, and the list of browsers says who did", async () => {
		const t = await setup();
		const result = await t.auth.login({
			password: PASSWORD,
			ip: "192.168.1.101",
			network: "lan",
			userAgent: SAFARI,
			secure: false,
		});
		if (result.answer.kind !== "approval") throw new Error("approval");
		const me = await t.approver();
		const [request] = (await me.call.approvals.waiting()).requests;
		if (!request) throw new Error("nothing waits");
		await me.call.approvals.approve({
			id: request.id,
			code: result.answer.code,
		});
		const done = t.auth.finishApproval({
			challenge: result.answer.challenge,
			ip: "192.168.1.101",
			network: "lan",
			userAgent: SAFARI,
			secure: false,
		});
		expect(done.state).toBe("approved");
		expect(done.setCookies).toHaveLength(2);
		const { devices } = await me.call.devices.list();
		expect(devices).toContainEqual(
			expect.objectContaining({
				name: "Safari on macOS",
				approvedVia: "device",
				approvedBy: "Test browser",
			}),
		);
		expect((await me.call.approvals.history())[0]).toMatchObject({
			outcome: "approved",
			address: "192.168.1.101",
			answeredBy: { via: "device", device: "Test browser" },
		});
	});

	test("the list of browsers names it as the approving device saw it", async () => {
		const t = await setup();
		const from = { ip: "192.168.1.101", network: "lan" as const };
		const result = await t.auth.login({
			...from,
			password: PASSWORD,
			userAgent: SAFARI,
			secure: false,
		});
		if (result.answer.kind !== "approval") throw new Error("approval");
		const me = await t.approver();
		const [request] = (await me.call.approvals.waiting()).requests;
		await me.call.approvals.approve({
			id: request?.id ?? "",
			code: result.answer.code,
		});
		const done = t.auth.finishApproval({
			...from,
			challenge: result.answer.challenge,
			userAgent: "Mozilla/5.0 (X11; Linux x86_64; rv:130.0) Firefox/130.0",
			secure: false,
		});
		expect(done.state).toBe("approved");
		const { devices } = await me.call.devices.list();
		expect(devices).toContainEqual(
			expect.objectContaining({
				name: "Safari on macOS",
				approvedVia: "device",
			}),
		);
		expect(devices.map((d) => d.name)).not.toContain("Firefox on Linux");
	});

	test("an address that asked too often is told so, and a known browser there still signs in", async () => {
		const t = await setup();
		const from = { ip: "192.168.1.101", network: "lan" as const };
		const signIn = (cookie?: string) =>
			t.auth.login({
				...from,
				password: PASSWORD,
				secure: false,
				...(cookie !== undefined && { cookie }),
			});
		const known = await signIn();
		if (known.answer.kind !== "approval") throw new Error("approval");
		t.auth.devices.approve("cli", known.answer.code);
		const done = t.auth.finishApproval({
			...from,
			challenge: known.answer.challenge,
			secure: false,
		});
		const cookie = done.setCookies.map((c) => c.split(";")[0]).join("; ");
		for (let n = 1; n < 5; n += 1) {
			const asked = await signIn();
			if (asked.answer.kind !== "approval") throw new Error("approval");
			t.auth.devices.withdraw(asked.answer.challenge, from.ip, "lan");
		}
		await expect(signIn()).rejects.toMatchObject({
			message: APPROVAL_TOO_SOON,
		});
		await expect(signIn(cookie)).resolves.toMatchObject({
			answer: { kind: "session" },
		});
	});

	test("the answers to the waiting browser do not depend on whether any device can be reached", async () => {
		const run = async (reachable: boolean) => {
			const t = await setup();
			if (reachable) {
				const me = await t.approver();
				t.db.$client
					.prepare(
						"insert into push_subscription (id, endpoint, p256dh, auth, name, created_at, device_id) values ('p', 'https://fcm.googleapis.com/x', 'k', 'a', 'Phone', 1, ?)",
					)
					.run(me.ctx.session.deviceId);
			}
			const from = { ip: "192.168.1.101", network: "lan" as const };
			const result = await t.auth.login({
				...from,
				password: PASSWORD,
				secure: false,
			});
			if (result.answer.kind !== "approval") throw new Error("approval");
			const { challenge, code, ...said } = result.answer;
			const poll = t.auth.finishApproval({
				...from,
				challenge,
				secure: false,
			});
			return { said, poll };
		};
		const without = await run(false);
		expect(await run(true)).toEqual(without);
		expect(without.said).toEqual({
			kind: "approval",
			via: "button",
			expiresAt: T0 + 5 * MINUTE,
			devices: true,
		});
	});

	test("the waiting page can give its place up", async () => {
		const t = await setup();
		const asked = t.ask(1);
		const ctx = t.context("lan", { session: null, ip: "192.168.1.101" });
		expect(
			await t
				.callerOf(ctx)
				.auth.approval({ challenge: asked.challenge, withdraw: true }),
		).toBe("expired");
		expect(t.auth.devices.waiting()).toEqual([]);
	});
});

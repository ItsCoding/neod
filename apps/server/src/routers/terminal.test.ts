import { createHost } from "@neo/host";
import {
	DEFAULT_TERMINAL_SETTINGS,
	type DeviceInfo,
	type FeatureId,
	TERMINAL_GONE,
	type TerminalSession,
	TRANSPORT_REFUSED_MESSAGE,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, test, vi } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit, setting } from "../db/schema.js";
import { TerminalRegistry } from "../terminal/registry.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const desktop: DeviceInfo = {
	id: "11111111-1111-4111-8111-111111111111",
	label: "Desktop · Chrome",
	kind: "desktop",
};
const phone: DeviceInfo = {
	id: "22222222-2222-4222-8222-222222222222",
	label: "Phone · Safari",
	kind: "phone",
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(features: FeatureId[] = ["home", "terminal"]) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const host = createHost({ NEO_HOST: "mock" });
	const registry = new TerminalRegistry({
		db,
		driver: host.terminal,
		user: "neo",
		clock: () => clock.now,
		timers: { setInterval: () => 0, clearInterval: () => {} },
	});
	const csrf = createCsrf(db, T0);
	const ctx = {
		deps: {
			db,
			auth,
			host,
			clock: () => clock.now,
			config: {
				origins: [],
				features,
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		metrics: {},
		terminal: registry,
		session,
		ip: "127.0.0.1",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: undefined,
		policy: { transportMode: () => "interim" },
		refusal: createRefusalAudit(db, () => clock.now),
		userAgent: undefined,
		csrfHeader: csrf.token(session.id),
		secureCookie: false,
		requireHttp: () => {},
		setCookie: () => {},
	} as unknown as Context;
	cleanup.push(async () => {
		for (const s of await host.terminal.list()) {
			if (s.id) await host.terminal.kill(s.id);
		}
		db.$client.close();
	});
	return {
		db,
		auth,
		clock,
		registry,
		host,
		session,
		ctx,
		caller: appRouter.createCaller(ctx),
		callerWith: (signal: AbortSignal) =>
			appRouter.createCaller(ctx, { signal }),
		auditRows: () =>
			db
				.select()
				.from(audit)
				.all()
				.filter((row) => row.action.startsWith("terminal.")),
	};
}

const HOUR = 3_600_000;

describe("terminal router", () => {
	describe("create and history obey the transport rule and need no fresh login", () => {
		test("a non-loopback peer is refused, audited, and nothing is started", async () => {
			const t = await setup();
			const existing = await t.caller.terminal.sessions.create({
				target: "host",
			});
			t.ctx.peer = "192.168.1.20";
			const create = t.caller.terminal.sessions.create({
				target: "host",
				command: "id",
			});
			await expect(create).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: TRANSPORT_REFUSED_MESSAGE,
				cause: { code: "FORBIDDEN" },
			});
			await expect(
				t.caller.terminal.history({ id: existing.id, lines: 10 }),
			).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: TRANSPORT_REFUSED_MESSAGE,
			});
			expect(await t.caller.terminal.sessions.list()).toHaveLength(1);
			expect(
				t
					.auditRows()
					.filter((row) => row.action === "terminal.refused transport"),
			).toHaveLength(1);
		});

		test("the peer is the TCP peer: a loopback peer behind a plain-HTTP proxy is refused, a forwarded https one is allowed", async () => {
			const t = await setup();
			t.ctx.forwardedProto = "http";
			await expect(
				t.caller.terminal.sessions.create({ target: "host" }),
			).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
			t.ctx.forwardedProto = "https";
			await t.caller.terminal.sessions.create({ target: "host" });
			t.ctx.peer = undefined;
			await expect(
				t.caller.terminal.sessions.create({ target: "host" }),
			).rejects.toMatchObject({ message: TRANSPORT_REFUSED_MESSAGE });
			t.ctx.peer = "100.100.1.2";
			t.ctx.forwardedProto = undefined;
			await t.caller.terminal.sessions.create({ target: "host" });
		});

		test("a login hours old is no obstacle: create, history, rename and settings all work, nothing is refused", async () => {
			const t = await setup();
			const existing = await t.caller.terminal.sessions.create({
				target: "host",
			});
			t.clock.now += 13 * HOUR;
			await t.caller.terminal.sessions.create({ target: "host" });
			await t.caller.terminal.history({ id: existing.id, lines: 10 });
			expect(
				t
					.auditRows()
					.filter((row) => row.action.startsWith("terminal.refused")),
			).toHaveLength(0);
			await t.caller.terminal.sessions.rename({ id: existing.id, name: "x" });
			await t.caller.terminal.settings.get();
		});

		test("loopback with a fresh login works", async () => {
			const t = await setup();
			const created = await t.caller.terminal.sessions.create({
				target: "host",
			});
			t.clock.now += 12 * HOUR;
			await expect(
				t.caller.terminal.history({ id: created.id, lines: 10 }),
			).resolves.toMatchObject({ text: expect.any(String) });
		});
	});

	test("create makes a session, lists it, audits it and stores no command or path", async () => {
		const t = await setup();
		const created = await t.caller.terminal.sessions.create({
			target: "host",
			name: "build box",
			cwd: "/tmp",
			command: "echo secret-command",
		});
		expect(created).toMatchObject({
			name: "build box",
			state: "running",
			target: "host",
		});
		expect(await t.caller.terminal.sessions.list()).toEqual([created]);
		const rows = t.auditRows();
		expect(rows).toMatchObject([
			{ action: "terminal.create", target: created.id, actor: "owner" },
		]);
		expect(JSON.stringify(rows)).not.toMatch(/secret-command|build box|\/tmp/);
	});

	test("create refuses an unknown target and hostile input", async () => {
		const t = await setup();
		await expect(
			t.caller.terminal.sessions.create({ target: "vm1" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		for (const input of [
			{ target: "host", name: "bad\nname" },
			{ target: "host", name: "" },
			{ target: "host", name: "x".repeat(61) },
			{ target: "host", cwd: "relative/path" },
			{ target: "host", cwd: "/tmp\n/etc" },
			{ target: "host", command: "x".repeat(501) },
			{ target: "../host" },
		]) {
			await expect(
				t.caller.terminal.sessions.create(input),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect(await t.caller.terminal.sessions.list()).toEqual([]);
	});

	test("the terminal switched off is UNAVAILABLE", async () => {
		const t = await setup(["home"]);
		await expect(t.caller.terminal.sessions.list()).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		await expect(
			t.caller.terminal.sessions.create({ target: "host" }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		await expect(
			t.caller.terminal.history({ id: "abcde12345", lines: 10 }),
		).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
	});

	test("rename, kill and the errors for a missing or ended session", async () => {
		const t = await setup();
		const { id } = await t.caller.terminal.sessions.create({ target: "host" });
		expect(
			await t.caller.terminal.sessions.rename({ id, name: "renamed" }),
		).toMatchObject({ name: "renamed" });
		await expect(
			t.caller.terminal.sessions.rename({ id: "abcde12345", name: "x" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });

		// its shell ends by itself: it stays in the list, with no history
		await t.host.terminal.kill(id);
		t.clock.now += 1000;
		await t.registry.reconcile();
		expect((await t.caller.terminal.sessions.list())[0]?.state).toBe("ended");
		await expect(
			t.caller.terminal.history({ id, lines: 10 }),
		).rejects.toMatchObject({ code: "CONFLICT" });

		// the owner ends one: it is gone at once, and the audit row stays
		expect(await t.caller.terminal.sessions.kill({ id })).toEqual({ ok: true });
		expect(await t.caller.terminal.sessions.list()).toEqual([]);
		expect(t.auditRows().map((row) => row.action)).toEqual([
			"terminal.create",
			"terminal.kill",
		]);
		await expect(
			t.caller.terminal.sessions.kill({ id: "abcde12345" }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		await expect(
			t.caller.terminal.history({ id, lines: 10 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("remove and clearEnded take ended rows out of the list, audited, and refuse a live session", async () => {
		const t = await setup();
		const a = await t.caller.terminal.sessions.create({ target: "host" });
		const b = await t.caller.terminal.sessions.create({ target: "host" });
		const live = await t.caller.terminal.sessions.create({ target: "host" });
		await expect(
			t.caller.terminal.sessions.remove({ id: live.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		await expect(
			t.caller.terminal.sessions.remove({ id: live.id, forget: true }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		// two shells end by themselves
		await t.host.terminal.kill(a.id);
		await t.host.terminal.kill(b.id);
		t.clock.now += 1000;
		await t.registry.reconcile();
		expect(await t.caller.terminal.sessions.remove({ id: a.id })).toEqual({
			ok: true,
		});
		await expect(
			t.caller.terminal.sessions.remove({ id: a.id }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(
			await t.caller.terminal.sessions.clearEnded({ target: "host" }),
		).toEqual({ removed: 1 });
		expect(await t.caller.terminal.sessions.clearEnded({})).toEqual({
			removed: 0,
		});
		expect((await t.caller.terminal.sessions.list()).map((s) => s.id)).toEqual([
			live.id,
		]);
		expect(t.auditRows().map((row) => [row.action, row.target])).toEqual([
			["terminal.create", a.id],
			["terminal.create", b.id],
			["terminal.create", live.id],
			["terminal.remove", a.id],
			["terminal.clear", "host"],
			["terminal.clear", "*"],
		]);
		// what a page with one of them on screen asks: whether the owner took it
		const why = (id: string) => t.caller.terminal.sessions.gone({ id });
		expect(await why(a.id)).toEqual({ why: TERMINAL_GONE.removed });
		expect(await why(b.id)).toEqual({ why: TERMINAL_GONE.removed });
		expect(await why(live.id)).toEqual({ why: null });
		expect(await why("zzzzzzzzzz")).toEqual({ why: null });
	});

	test("remove and clearEnded need a login and the CSRF token, and stay open to an older login", async () => {
		const t = await setup();
		const { id } = await t.caller.terminal.sessions.create({ target: "host" });
		await t.host.terminal.kill(id);
		t.clock.now += 1000;
		await t.registry.reconcile();
		const good = t.ctx.csrfHeader;
		t.ctx.csrfHeader = "wrong";
		await expect(
			t.caller.terminal.sessions.remove({ id }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(
			t.caller.terminal.sessions.clearEnded({}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		t.ctx.csrfHeader = good;
		t.clock.now += 13 * HOUR;
		await t.caller.terminal.sessions.remove({ id });
		t.auth.revoke(t.session.id);
		await expect(
			t.caller.terminal.sessions.clearEnded({}),
		).rejects.toMatchObject({ code: "UNAUTHORIZED" });
	});

	test("detach force-detaches a device", async () => {
		const t = await setup();
		const { id } = await t.caller.terminal.sessions.create({ target: "host" });
		t.registry.attach(id, desktop, "controller");
		t.registry.attach(id, phone, "mirror");
		await t.caller.terminal.sessions.detach({ id, deviceId: phone.id });
		expect(t.registry.get(id)?.mirrors).toEqual([]);
		expect(t.registry.get(id)?.controller?.device.id).toBe(desktop.id);
		await expect(
			t.caller.terminal.sessions.detach({
				id: "abcde12345",
				deviceId: phone.id,
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	test("watch yields the list now and again on every change, and ends with the client", async () => {
		const t = await setup();
		const abort = new AbortController();
		const stream = (await t
			.callerWith(abort.signal)
			.terminal.sessions.watch()) as AsyncIterable<TerminalSession[]>;
		const it = stream[Symbol.asyncIterator]();
		expect((await it.next()).value).toEqual([]);
		const { id } = await t.registry.create({ target: "host" });
		expect(
			((await it.next()).value as TerminalSession[]).map((s) => s.id),
		).toEqual([id]);
		t.registry.attach(id, desktop, "controller");
		const next = (await it.next()).value as TerminalSession[];
		expect(next[0]?.controller?.device.id).toBe(desktop.id);
		expect(t.registry.events.listenerCount("change")).toBe(1);
		const waiting = it.next();
		abort.abort();
		expect((await waiting).done).toBe(true);
		expect(t.registry.events.listenerCount("change")).toBe(0);
	});

	test("watch stops for a revoked session", async () => {
		const t = await setup();
		const stream = (await t.caller.terminal.sessions.watch()) as AsyncIterable<
			TerminalSession[]
		>;
		const it = stream[Symbol.asyncIterator]();
		await it.next();
		t.auth.revoke(t.session.id);
		await t.registry.create({ target: "host" });
		await expect(it.next()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
	});

	test("push reaches terminal.events with the controller as sender", async () => {
		const t = await setup();
		const { id } = await t.registry.create({ target: "host", name: "work" });
		await expect(
			t.caller.terminal.sessions.push({ id, toDeviceId: phone.id }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		t.registry.attach(id, desktop, "controller");

		const abort = new AbortController();
		const stream = (await t
			.callerWith(abort.signal)
			.terminal.events()) as AsyncIterable<unknown>;
		const it = stream[Symbol.asyncIterator]();
		const first = it.next();
		await t.caller.terminal.sessions.push({ id, toDeviceId: phone.id });
		expect((await first).value).toEqual({
			type: "push",
			sessionId: id,
			title: "work",
			from: desktop,
			toDeviceId: phone.id,
		});
		abort.abort();
	});

	test("history returns the capture with its ANSI sequences", async () => {
		const t = await setup();
		const { id } = await t.registry.create({ target: "host" });
		const pty = await t.host.terminal.attach(id, {
			mode: "control",
			cols: 80,
			rows: 24,
		});
		pty.write("printf '\\033[31mred\\033[0m\\n'\n");
		const result = await vi.waitFor(
			async () => {
				const r = await t.caller.terminal.history({ id, lines: 100 });
				if (!r.text.includes("\u001b[31mred\u001b[0m")) throw new Error("wait");
				return r;
			},
			{ timeout: 5000 },
		);
		pty.close();
		expect(result).toMatchObject({ truncated: false, capturedAt: T0 });
		const small = await t.caller.terminal.history({ id, lines: 1 });
		expect(small.truncated).toBe(true);
	});

	test("history bounds and ids are validated", async () => {
		const t = await setup();
		for (const input of [
			{ id: "abcde12345", lines: 0 },
			{ id: "abcde12345", lines: 50_001 },
			{ id: "abcde12345", lines: 1.5 },
			{ id: "../etc/passwd", lines: 10 },
			{ id: "abcde12345; rm", lines: 10 },
		]) {
			await expect(t.caller.terminal.history(input)).rejects.toMatchObject({
				code: "BAD_REQUEST",
			});
		}
		await expect(
			t.caller.terminal.history({ id: "abcde12345", lines: 10 }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
	});

	describe("clipboard history", () => {
		test("list returns what was copied, clear empties it", async () => {
			const t = await setup();
			const { id } = await t.registry.create({ target: "host" });
			expect(await t.caller.terminal.clipboard.list({ id })).toEqual({
				entries: [],
				dropped: 0,
			});
			t.registry.clipboard.add(id, "one");
			t.registry.clipboard.add(id, "two");
			const listed = await t.caller.terminal.clipboard.list({ id });
			expect(listed.entries.map((e) => e.text)).toEqual(["one", "two"]);
			expect(await t.caller.terminal.clipboard.clear({ id })).toEqual({
				ok: true,
			});
			expect(await t.caller.terminal.clipboard.list({ id })).toEqual({
				entries: [],
				dropped: 0,
			});
		});

		test("both obey the transport rule, audited as a refusal", async () => {
			const t = await setup();
			const { id } = await t.registry.create({ target: "host" });
			t.registry.clipboard.add(id, "secret");
			const calls = [
				() => t.caller.terminal.clipboard.list({ id }),
				() => t.caller.terminal.clipboard.clear({ id }),
			];
			t.ctx.peer = "192.168.1.20";
			for (const call of calls) {
				await expect(call()).rejects.toMatchObject({
					code: "FORBIDDEN",
					message: TRANSPORT_REFUSED_MESSAGE,
				});
			}
			expect(t.registry.clipboard.history(id).entries).toHaveLength(1);
			expect(t.auditRows().map((row) => row.action)).toEqual(
				expect.arrayContaining(["terminal.refused transport"]),
			);
		});

		test("a signed-out caller and a mutation without the CSRF token are refused", async () => {
			const t = await setup();
			const { id } = await t.registry.create({ target: "host" });
			t.registry.clipboard.add(id, "secret");
			const signedOut = appRouter.createCaller({
				...t.ctx,
				session: undefined,
			} as unknown as Context);
			await expect(
				signedOut.terminal.clipboard.list({ id }),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
			await expect(
				signedOut.terminal.clipboard.clear({ id }),
			).rejects.toMatchObject({ code: "UNAUTHORIZED" });
			const noCsrf = appRouter.createCaller({
				...t.ctx,
				csrfHeader: undefined,
			} as unknown as Context);
			await expect(
				noCsrf.terminal.clipboard.clear({ id }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(t.registry.clipboard.history(id).entries).toHaveLength(1);
		});

		test("an unknown or ended session, a bad id, and the terminal switched off", async () => {
			const t = await setup();
			const { id } = await t.registry.create({ target: "host" });
			await expect(
				t.caller.terminal.clipboard.list({ id: "abcde12345" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(
				t.caller.terminal.clipboard.clear({ id: "abcde12345" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			await expect(
				t.caller.terminal.clipboard.list({ id: "../etc" }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await t.host.terminal.kill(id);
			t.clock.now += 1000;
			await t.registry.reconcile();
			await expect(
				t.caller.terminal.clipboard.list({ id }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			await t.registry.kill(id);
			await expect(
				t.caller.terminal.clipboard.list({ id }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });

			const off = await setup(["home"]);
			await expect(
				off.caller.terminal.clipboard.list({ id: "abcde12345" }),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		});
	});

	test("settings default, merge, persist in the setting table and validate", async () => {
		const t = await setup();
		expect(await t.caller.terminal.settings.get()).toEqual(
			DEFAULT_TERMINAL_SETTINGS,
		);
		const after = await t.caller.terminal.settings.set({
			fontSize: 16,
			scheme: "solarized",
		});
		expect(after).toEqual({
			...DEFAULT_TERMINAL_SETTINGS,
			fontSize: 16,
			scheme: "solarized",
		});
		expect(
			await t.caller.terminal.settings.set({ scheme: "one-dark-darker" }),
		).toMatchObject({ scheme: "one-dark-darker" });
		await t.caller.terminal.settings.set({ scheme: "solarized" });
		expect(await t.caller.terminal.settings.set({ bell: true })).toMatchObject({
			fontSize: 16,
			bell: true,
		});
		const row = t.db
			.select()
			.from(setting)
			.where(eq(setting.key, "terminal"))
			.get();
		expect(row?.value).toMatchObject({ fontSize: 16, bell: true });

		for (const patch of [
			{ fontSize: 10 },
			{ fontSize: 21 },
			{ scrollbackLines: 499 },
			{ scrollbackLines: 50_001 },
			{ scheme: "pink" },
			{ autoDetachMin: 0 },
		]) {
			await expect(
				t.caller.terminal.settings.set(patch as never),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
		}
		expect((await t.caller.terminal.settings.get()).fontSize).toBe(16);
	});

	describe("quick starts", () => {
		const logs = {
			id: "q1",
			name: "Logs",
			target: "host",
			cwd: "/srv/app",
			command: "docker compose logs -f",
		};

		const deploy = { id: "q2", name: "Deploy", target: "dev-box" };

		test("are stored with the settings and kept by a change that does not name them", async () => {
			const t = await setup();
			expect((await t.caller.terminal.settings.get()).templates).toEqual([]);
			const saved = await t.caller.terminal.settings.quickStarts.add(logs);
			expect(saved.templates).toEqual([logs]);
			const after = await t.caller.terminal.settings.set({ bell: true });
			expect(after.templates).toEqual([logs]);
		});

		test("are changed one at a time by id: a page with an older list loses none of the others", async () => {
			const t = await setup();
			const { quickStarts } = t.caller.terminal.settings;
			await quickStarts.add(deploy);
			// added on the phone while the desktop still shows only "Deploy"
			await quickStarts.add(logs);
			expect(
				(await quickStarts.rename({ id: "q2", name: "Ship" })).templates,
			).toEqual([{ ...deploy, name: "Ship" }, logs]);
			expect((await quickStarts.remove({ id: "q2" })).templates).toEqual([
				logs,
			]);
			// removed twice is removed
			expect((await quickStarts.remove({ id: "q2" })).templates).toEqual([
				logs,
			]);
			await expect(
				quickStarts.rename({ id: "q2", name: "Back" }),
			).rejects.toMatchObject({ code: "NOT_FOUND" });
			// the whole list is not written through the preferences any more
			await t.caller.terminal.settings.set({ templates: [] } as never);
			expect((await t.caller.terminal.settings.get()).templates).toEqual([
				logs,
			]);
		});

		test("refuses more than 12, a long name, a relative folder, a NUL and a double id", async () => {
			const t = await setup();
			const { quickStarts } = t.caller.terminal.settings;
			for (const bad of [
				{ ...logs, name: "x".repeat(41) },
				{ ...logs, name: "" },
				{ ...logs, cwd: "srv/app" },
				{ ...logs, command: "a\0b" },
			]) {
				await expect(quickStarts.add(bad)).rejects.toMatchObject({
					code: "BAD_REQUEST",
				});
			}
			await quickStarts.add(logs);
			await expect(quickStarts.add(logs)).rejects.toMatchObject({
				code: "CONFLICT",
			});
			for (const name of ["", "x".repeat(41), "a\0b"])
				await expect(
					quickStarts.rename({ id: logs.id, name }),
				).rejects.toMatchObject({ code: "BAD_REQUEST" });
			for (let i = 2; i <= 12; i++)
				await quickStarts.add({ ...logs, id: `n${i}` });
			await expect(
				quickStarts.add({ ...logs, id: "n13" }),
			).rejects.toMatchObject({ code: "CONFLICT" });
			const stored = (await t.caller.terminal.settings.get()).templates;
			expect(stored).toHaveLength(12);
			expect(stored[0]).toEqual(logs);
		});

		test("are written and read by the panel only, never by an API token or an Assistant run", async () => {
			const t = await setup();
			await t.caller.terminal.settings.quickStarts.add(logs);
			for (const extra of [
				{ apiToken: { id: "t1", name: "script" } },
				{ assistant: { chatId: "c1" } },
			]) {
				const other = appRouter.createCaller({ ...t.ctx, ...extra });
				const { quickStarts } = other.terminal.settings;
				for (const call of [
					() => quickStarts.add({ ...logs, id: "q9" }),
					() => quickStarts.rename({ id: logs.id, name: "Mine" }),
					() => quickStarts.remove({ id: logs.id }),
				])
					await expect(call()).rejects.toMatchObject({ code: "FORBIDDEN" });
				expect((await other.terminal.settings.get()).templates).toEqual([]);
				const changed = await other.terminal.settings.set({ bell: true });
				expect(changed).toMatchObject({ bell: true, templates: [] });
			}
			expect((await t.caller.terminal.settings.get()).templates).toEqual([
				logs,
			]);
		});

		test("are not written over a connection terminals are refused on", async () => {
			const t = await setup();
			t.ctx.peer = "192.168.1.20";
			const { quickStarts } = t.caller.terminal.settings;
			for (const call of [
				() => quickStarts.add(logs),
				() => quickStarts.rename({ id: logs.id, name: "Mine" }),
				() => quickStarts.remove({ id: logs.id }),
			])
				await expect(call()).rejects.toMatchObject({
					message: TRANSPORT_REFUSED_MESSAGE,
				});
			// the other preferences are no command
			await expect(
				t.caller.terminal.settings.set({ bell: true }),
			).resolves.toMatchObject({ bell: true, templates: [] });
		});
	});

	test("stored garbage falls back to the defaults", async () => {
		const t = await setup();
		t.db
			.insert(setting)
			.values({ key: "terminal", value: { fontSize: "huge" }, updatedAt: T0 })
			.run();
		expect(await t.caller.terminal.settings.get()).toEqual(
			DEFAULT_TERMINAL_SETTINGS,
		);
	});

	test("a new session records the scrollback setting", async () => {
		const t = await setup();
		await t.caller.terminal.settings.set({ scrollbackLines: 800 });
		const registry = new TerminalRegistry({
			db: t.db,
			driver: t.host.terminal,
			user: "neo",
			scrollbackLines: () => 800,
		});
		expect((await registry.create({ target: "host" })).scrollbackLines).toBe(
			800,
		);
	});
});

describe("terminal targets: containers", () => {
	test("the running containers are targets with the docker feature, and a shell in one runs without a command or folder", async () => {
		const t = await setup(["home", "terminal", "docker"]);
		const targets = await t.caller.terminal.targets.list();
		const containers = targets.filter((target) => target.kind === "container");
		expect(containers.length).toBeGreaterThan(0);
		expect(targets[0]).toMatchObject({ id: "host", kind: "host" });
		for (const container of containers)
			expect(container.id).toMatch(/^[a-f0-9]{12}$/);
		const [first] = containers;
		const session = await t.caller.terminal.sessions.create({
			target: first?.id ?? "",
			name: first?.label,
		});
		expect(session).toMatchObject({ target: first?.id, state: "running" });
		await expect(
			t.caller.terminal.sessions.create({
				target: first?.id ?? "",
				command: "id",
			}),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
		await t.caller.terminal.sessions.kill({ id: session.id });
	});

	test("without the docker feature the containers are not targets, and creating one is refused", async () => {
		const t = await setup(["home", "terminal"]);
		const targets = await t.caller.terminal.targets.list();
		expect(targets.map((target) => target.kind)).toEqual(["host"]);
		const hidden = (await t.host.terminal.targets?.())?.find(
			(target) => target.kind === "container",
		);
		await expect(
			t.caller.terminal.sessions.create({ target: hidden?.id ?? "" }),
		).rejects.toMatchObject({ code: "BAD_REQUEST" });
	});
});

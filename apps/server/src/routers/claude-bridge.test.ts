import { createHash } from "node:crypto";
import { createHost, type RunScriptOptions } from "@neo/host";
import { CONFIRM_MESSAGE } from "@neo/shared";
import { afterEach, describe, expect, test, vi } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import {
	BLOCKED_COMMANDS,
	SAFE_COMMANDS,
} from "../claude-view/bridge/commands.js";
import { createClaudeBridge } from "../claude-view/bridge/services.js";
import { BRIDGE_CONFIG_SCRIPT } from "../claude-view/bridge/setup.js";
import { readOwnerCommands } from "../claude-view/bridge/tokens.js";
import { STATUS_SCRIPT } from "../claude-view/install.js";
import { BUNDLE } from "../claude-view/plugin/bundle.gen.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { audit } from "../db/schema.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";

const T0 = 1_800_000_000_000;
const PASSWORD = "correct horse battery";
const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const installedStatus = () =>
	[
		"cli yes",
		"stamp 1000",
		`entry "neo@neo-os": [{"scope":"user","installPath":"/home/neo/.claude/plugins/cache/neo-os/neo/${BUNDLE.version}","version":"${BUNDLE.version}"}]`,
		"enabled true",
		...BUNDLE.files
			.filter((f) => f.path.startsWith("neo/"))
			.map((f) => `file ${sha(f.content)} ${f.path.slice(4)}`),
		"end",
		"",
	].join("\n");

async function setup(options: { installed?: boolean } = {}) {
	const clock = { now: T0 };
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => clock.now });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const host = createHost({ NEO_HOST: "mock" });
	const calls: RunScriptOptions[] = [];
	const runScript = vi.fn(async (o: RunScriptOptions) => {
		calls.push(o);
		const out = (stdout: string) => ({ code: 0, stdout, stderr: "" });
		if (o.script === STATUS_SCRIPT)
			return out(
				options.installed === false ? "cli yes\nend\n" : installedStatus(),
			);
		if (o.script === BRIDGE_CONFIG_SCRIPT) return out("neo-cv:ok\n");
		throw new Error("unexpected script");
	});
	host.terminal.runScript = runScript;
	const bridge = createClaudeBridge({
		db,
		now: () => clock.now,
		run: runScript as never,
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
				features: ["home", "terminal"],
				version: "1",
				cookieSecure: "false",
			},
		},
		csrf,
		metrics: {},
		services: { claudeBridge: bridge },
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
	cleanup.push(() => db.$client.close());
	return {
		db,
		calls,
		ctx,
		caller: appRouter.createCaller(ctx),
		confirm: () => auth.confirm(session, PASSWORD, undefined, "10.0.0.5"),
		rows: () => db.select().from(audit).all(),
	};
}

describe("claudeBridge.commands", () => {
	test("get returns the owner's list and the two built-in lists", async () => {
		const t = await setup();
		expect(await t.caller.claudeBridge.commands.get()).toEqual({
			commands: [],
			safe: [...SAFE_COMMANDS],
			blocked: [...BLOCKED_COMMANDS],
		});
	});

	test("set needs the confirmation", async () => {
		const t = await setup();
		await expect(
			t.caller.claudeBridge.commands.set({ commands: ["review"] }),
		).rejects.toThrow(CONFIRM_MESSAGE);
		expect(readOwnerCommands(t.db)).toEqual([]);
	});

	test("set stores a validated list and writes it to every machine with the plugin", async () => {
		const t = await setup();
		await t.confirm();
		const result = await t.caller.claudeBridge.commands.set({
			commands: ["review", "security-review"],
		});
		expect(result.commands).toEqual(["review", "security-review"]);
		expect(result.machines).toEqual({ host: "configured" });
		expect(readOwnerCommands(t.db)).toEqual(["review", "security-review"]);
		expect(
			t.calls.filter((c) => c.script === BRIDGE_CONFIG_SCRIPT),
		).toHaveLength(1);
		expect(await t.caller.claudeBridge.commands.get()).toMatchObject({
			commands: ["review", "security-review"],
		});
		const actions = t.rows().map((r) => r.action);
		expect(actions).toContain("claude.commands.set");
		expect(actions).toContain("claude.bridge.configured");
		expect(JSON.stringify(t.rows())).not.toContain("security-review");
	});

	test("set drops what is not a command name and the commands that never go in, and says what it kept", async () => {
		const t = await setup();
		await t.confirm();
		const result = await t.caller.claudeBridge.commands.set({
			commands: [
				"Bad Name",
				"../x",
				"logout",
				"log-out",
				"neo-status",
				"neo:pause",
				"plugin",
				"",
				"review",
				"review",
			],
		});
		expect(result.commands).toEqual(["review"]);
		expect(readOwnerCommands(t.db)).toEqual(["review"]);
		await t.confirm();
		await expect(
			t.caller.claudeBridge.commands.set({ commands: ["x".repeat(65)] }),
		).rejects.toThrow();
	});

	test("a machine without the plugin gets no config write", async () => {
		const t = await setup({ installed: false });
		await t.confirm();
		const result = await t.caller.claudeBridge.commands.set({
			commands: ["review"],
		});
		expect(result.machines).toEqual({});
		expect(
			t.calls.filter((c) => c.script === BRIDGE_CONFIG_SCRIPT),
		).toHaveLength(0);
	});

	test("an API token or an Assistant run is refused", async () => {
		const t = await setup();
		await t.confirm();
		for (const marker of [
			{ apiToken: { id: "tok1", name: "ci" } },
			{ assistant: { chatId: "c1" } },
		]) {
			const refused = appRouter.createCaller({
				...t.ctx,
				...marker,
			} as Context);
			await expect(
				refused.claudeBridge.commands.set({ commands: ["review"] }),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
		}
		expect(readOwnerCommands(t.db)).toEqual([]);
	});
});

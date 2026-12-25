import { createHost } from "@neo/host";
import { CONFIRM_MESSAGE, SshServerPasswordInput } from "@neo/shared";
import { afterEach, describe, expect, test } from "vitest";
import { signIn } from "../../test/signin.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import type { Context } from "../context.js";
import { createCsrf } from "../csrf.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { appRouter } from "./index.js";
import { sshServersRouter } from "./sshServers.js";

const PASSWORD = "correct horse battery";
const T0 = Date.UTC(2026, 11, 23);

const cleanup: Array<() => void> = [];
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

interface Schema {
	_zod: {
		def: {
			type: string;
			shape?: Record<string, Schema>;
			element?: Schema;
			innerType?: Schema;
			options?: Schema[];
		};
	};
}

/** Every field of a schema as `[name, the type at its end]`. */
function fields(schema: Schema, name = ""): [string, string][] {
	const { def } = schema._zod;
	if (def.shape)
		return Object.entries(def.shape).flatMap(([key, value]) =>
			fields(value, key),
		);
	if (def.element) return fields(def.element, name);
	if (def.innerType) return fields(def.innerType, name);
	if (def.options) return def.options.flatMap((option) => fields(option, name));
	return [[name, def.type]];
}

const procedures = Object.entries(
	(
		sshServersRouter as unknown as {
			_def: { procedures: Record<string, { _def: { output?: Schema } }> };
		}
	)._def.procedures,
);

describe("what a saved server call can answer", () => {
	test("every call declares its output, and no output has a field for a password or a private key", () => {
		expect(procedures.map(([name]) => name).sort()).toEqual([
			"add",
			"chooseKey",
			"claude",
			"claudeOff",
			"claudeOn",
			"claudeUpdate",
			"get",
			"installKey",
			"list",
			"probe",
			"publicKey",
			"remove",
			"removePassword",
			"retryPassword",
			"setPassword",
			"test",
			"trustHostKey",
			"update",
			"useKeyInstead",
			"vscode",
			"vscodeOff",
			"vscodeOn",
		]);
		const all = procedures.flatMap(([name, procedure]) => {
			const { output } = procedure._def;
			if (!output) throw new Error(`${name} declares no output`);
			return fields(output);
		});
		expect(all.length).toBeGreaterThan(50);
		// `cleared.password` says that one was cleared, not what it was
		expect(
			all.filter(
				([name, type]) =>
					/password|passphrase|private|secret/i.test(name) &&
					type !== "boolean",
			),
		).toEqual([]);
		// the walk sees such a field where there is one
		expect(fields(SshServerPasswordInput as unknown as Schema)).toContainEqual([
			"password",
			"string",
		]);
	});
});

async function setup() {
	const db = openDb(":memory:");
	runMigrations(db);
	const auth = createAuth(db, { now: () => T0 });
	await auth.setupWithToken(issueSetupToken(db, T0), PASSWORD);
	const login = await signIn(auth, PASSWORD, "127.0.0.1", "test", false);
	if (!("session" in login)) throw new Error("expected a session");
	const { session } = login;
	const csrf = createCsrf(db, T0);
	const context = (over: object) =>
		({
			deps: {
				db,
				auth,
				host: createHost({ NEO_HOST: "mock" }),
				clock: () => T0,
				config: {
					origins: [],
					features: ["terminal"],
					version: "1",
					cookieSecure: "false",
				},
			},
			csrf,
			metrics: {},
			services: { sshServers: { list: () => [] } },
			session,
			ip: "127.0.0.1",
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
			...over,
		}) as unknown as Context;
	cleanup.push(() => db.$client.close());
	return { context };
}

describe("who may call about saved servers", () => {
	test("the panel may; no Assistant run and no API token, whatever the call", async () => {
		const t = await setup();
		await expect(
			appRouter.createCaller(t.context({})).sshServers.list(),
		).resolves.toEqual([]);
		for (const over of [
			{ assistant: { chatId: "c1" } },
			{ apiToken: { id: "t1", name: "code" } },
		]) {
			const caller = appRouter.createCaller(t.context(over))
				.sshServers as unknown as Record<string, () => Promise<unknown>>;
			for (const [name] of procedures)
				await expect(caller[name]?.(), name).rejects.toMatchObject({
					message: "Saved servers are not available to the Assistant.",
				});
		}
	});

	test("VS Code for a session on a saved server is the panel's only, and needs terminal.servers", async () => {
		const t = await setup();
		const base = t.context({}).deps;
		const over = (features: string[], more: object = {}) =>
			t.context({
				deps: { ...base, config: { ...base.config, features } },
				services: { vscode: {} },
				terminal: {
					get: () => ({ state: "running", target: "srv-0a1b2c3d" }),
				},
				...more,
			});
		const status = (context: Context) =>
			appRouter
				.createCaller(context)
				.vscode.status({ sessionId: "abcdefghij" });
		const on = ["terminal", "terminal.servers", "vscode"];
		for (const more of [
			{ assistant: { chatId: "c1" } },
			{ apiToken: { id: "t1", name: "code" } },
		])
			await expect(status(over(on, more))).rejects.toMatchObject({
				message: "Saved servers are not available to the Assistant.",
			});
		await expect(status(over(["terminal", "vscode"]))).rejects.toMatchObject({
			message: "Saved servers are not enabled",
		});
	});

	test("what changes how a server signs in, or whom neod trusts, asks for password and code", async () => {
		const t = await setup();
		const caller = appRouter.createCaller(t.context({}))
			.sshServers as unknown as Record<string, () => Promise<unknown>>;
		const asking: string[] = [];
		for (const [name] of procedures) {
			const said = await caller[name]?.().then(
				() => "",
				(error: Error) => error.message,
			);
			if (said === CONFIRM_MESSAGE) asking.push(name);
		}
		expect(asking.sort()).toEqual([
			"add",
			"chooseKey",
			"claudeOff",
			"claudeOn",
			"claudeUpdate",
			"installKey",
			"remove",
			"removePassword",
			"retryPassword",
			"setPassword",
			"trustHostKey",
			"useKeyInstead",
			"vscodeOff",
			"vscodeOn",
		]);
	});
});

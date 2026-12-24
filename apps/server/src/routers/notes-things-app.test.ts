// The whole app on the mock host: a session that really comes in from another network learns nothing of a closed app's things.
import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { createHost } from "@neo/host";
import { afterEach, describe, expect, test, vi } from "vitest";
import { sessionOn } from "../../test/signin.js";
import { PRESET, writePolicy } from "../access/policy.js";
import { createApp } from "../app.js";
import { createAuth } from "../auth/sessions.js";
import { issueSetupToken } from "../auth/setup-token.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";

const T0 = 1_800_000_000_000;
const TAILSCALE = "100.101.102.103";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
	vi.unstubAllEnvs();
});

describe("notes.things in the app", () => {
	test("names and states from the LAN, hidden from a network that does not see the app", async () => {
		// The mock stacks are only put there when the process says it runs on the mock host.
		vi.stubEnv("NEO_HOST", "mock");
		const db = openDb(":memory:");
		runMigrations(db);
		const key = randomBytes(32);
		const auth = createAuth(db, { now: () => T0, dataKey: key });
		// Moved on before each look, so that the feed reads anew.
		let now = T0;
		let peer = "127.0.0.1";
		const app = await createApp({
			db,
			auth,
			dataKey: key,
			host: createHost({ NEO_HOST: "mock" }),
			clock: () => now,
			terminal: { peerAddress: (_request: IncomingMessage) => peer },
			config: {
				origins: ["https://neo.test"],
				features: ["notes", "machines", "docker"],
				version: "1",
				cookieSecure: "false",
			},
		});
		cleanup.push(async () => {
			await app.close();
			db.$client.close();
		});
		await auth.setupWithToken(issueSetupToken(db, T0), "correct horse battery");
		const policy = structuredClone(PRESET);
		policy.levels.notes.tailscale = "view";
		policy.levels.machines.tailscale = "hidden";
		policy.levels.docker.tailscale = "view";
		writePolicy(db, policy, "owner", T0);
		await app.ready();

		let session = sessionOn(db, "lan", T0);
		const call = async (path: string, input: unknown) => {
			const res = await app.inject({
				method: "GET",
				url: `/trpc/${path}?input=${encodeURIComponent(JSON.stringify(input))}`,
				headers: { cookie: session.cookie },
			});
			expect(res.statusCode, res.body).toBe(200);
			return res.json().result.data;
		};
		const found = await vi.waitFor(async () => {
			now += 6_000;
			const data = await call("notes.things.search", { query: "" });
			expect(data.unavailable).toEqual([]);
			expect(data.things.map((t: { kind: string }) => t.kind)).toContain(
				"stack",
			);
			return data;
		});
		const of = (kind: string) =>
			found.things.find(
				(t: { kind: string; id: string }) =>
					t.kind === kind && t.id !== "this-server",
			) as { kind: string; id: string; name: string; state: string };
		const machine = of("machine");
		const stack = of("stack");
		expect(machine.name).toBeTruthy();
		expect(stack.name).toBeTruthy();
		expect(of("container")).toBeTruthy();

		peer = TAILSCALE;
		session = sessionOn(db, "tailscale", T0);
		const refs = [machine, stack].map(({ kind, id }) => ({ kind, id }));
		const { things } = await call("notes.things.status", { refs });
		expect(things[0]).toMatchObject({ state: "hidden", name: null });
		expect(things[1]).toMatchObject({ name: stack.name, state: stack.state });
		const there = await call("notes.things.search", { query: "" });
		expect(there.hidden).toEqual(["machine"]);
		expect(JSON.stringify(there)).not.toContain(machine.name);
	});
});

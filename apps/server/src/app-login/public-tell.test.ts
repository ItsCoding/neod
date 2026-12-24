import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { type Db, openDb } from "../db/open.js";
import { appPublic, publicHostname, stack } from "../db/schema.js";
import { publicName, targetOf } from "./public-names.js";
import type { PublicState } from "./public-rules.js";
import { heldOf, planTellApp, renewedAudience } from "./public-tell.js";

const STACK = "stack000001a";
const MACHINE = "11111111-2222-4333-8444-555555555555";

let db: Db;
const cleanup: Array<() => void> = [];
beforeEach(() => {
	db = openDb(":memory:");
	cleanup.push(() => db.$client.close());
	runMigrations(db);
	db.insert(stack)
		.values({
			id: STACK,
			name: "music",
			sourceKind: "inline",
			source: {},
			tags: [],
			autoDeploy: {},
			restartPolicy: "unless-stopped",
			hooks: [],
			limits: {},
			createdAt: 1,
			updatedAt: 1,
		})
		.run();
});
afterEach(() => {
	for (const fn of cleanup.splice(0)) fn();
});

const stored = (over: Partial<PublicState> = {}): PublicState => {
	const n: PublicState = {
		id: "h1",
		kind: "stack",
		stackId: STACK,
		machineId: null,
		service: "web",
		port: 8080,
		hostname: "music.example.com",
		mode: "access",
		enabled: true,
		tellApp: false,
		...over,
	};
	db.insert(publicHostname)
		.values({
			id: n.id as string,
			kind: n.kind,
			stackId: n.stackId,
			machineId: n.machineId,
			hostname: n.hostname,
			zone: "example.com",
			service: n.service,
			port: n.port,
			enabled: true,
			access: { mode: n.mode, emails: ["sam@example.com"] },
			createdAt: 1,
		})
		.run();
	return n;
};
const machine = () =>
	stored({
		kind: "machine",
		stackId: null,
		machineId: MACHINE,
		service: null,
		port: 80,
	});

/** As the service writes it. */
const write = (n: PublicState, on: boolean, confirm = false) => {
	const values = planTellApp(db, n, on, confirm);
	db.insert(appPublic)
		.values({ hostnameId: n.id as string, ...values })
		.onConflictDoUpdate({ target: appPublic.hostnameId, set: values })
		.run();
};

describe("switching Tell the app at a public name", () => {
	test("on makes the id of its passes, once; off keeps it", () => {
		const n = stored();
		write(n, true);
		const first = publicName(db, "h1").passAudience;
		expect(first).toMatch(/^[0-9a-f]{32}$/);
		expect(publicName(db, "h1").tellApp).toBe(true);
		write(n, false);
		write(n, true);
		expect(publicName(db, "h1")).toMatchObject({
			tellApp: true,
			passAudience: first,
		});
	});

	test("only for a name behind Cloudflare Access", () => {
		expect(() =>
			planTellApp(db, stored({ mode: "public" }), true, false),
		).toThrow(/behind Cloudflare Access/);
	});

	test("not where the app also has a direct port, whatever is confirmed", () => {
		const n = stored();
		db.update(stack)
			.set({ direct: { hostPort: 9000 } as never })
			.run();
		expect(() => planTellApp(db, n, true, true)).toThrow(
			/direct port \(9000\)/,
		);
		expect(() => planTellApp(db, n, false, false)).not.toThrow();
	});

	test("a machine only with the owner's word, which holds for that machine and port", () => {
		const n = machine();
		expect(() => planTellApp(db, n, true, false)).toThrow(/confirm/i);
		write(n, true, true);
		expect(heldOf(db, n)).toBeNull();
		expect(heldOf(db, { ...n, port: 81 })).toEqual({ reason: "unconfirmed" });
		// off and on again asks nothing: the word was given for this target
		write(n, false);
		expect(() => planTellApp(db, n, true, false)).not.toThrow();
	});

	test("the owner's word about a stack's name is about its service and port", () => {
		const n = stored();
		write(n, true, true);
		const word = publicName(db, "h1").confirmedTarget;
		const of = (over: Partial<PublicState>) =>
			targetOf({ ...n, ...over, id: "h1" });
		expect(of({})).toBe(word);
		expect(of({ service: "api" })).not.toBe(word);
		expect(of({ port: 9000 })).not.toBe(word);
	});

	test("a name that leads elsewhere gets new passes; a rename or another address keeps them", () => {
		const n = stored();
		write(n, true);
		const first = publicName(db, "h1").passAudience;
		expect(
			renewedAudience(db, n, { ...n, hostname: "songs.example.com" }),
		).toBeNull();
		for (const after of [
			{ ...n, port: 9000 },
			{ ...n, service: "api" },
		]) {
			const renewed = renewedAudience(db, n, after);
			expect(renewed).toMatch(/^[0-9a-f]{32}$/);
			expect(renewed).not.toBe(first);
		}
		// a name that never told anything has none to renew
		db.delete(appPublic).where(eq(appPublic.hostnameId, "h1")).run();
		expect(renewedAudience(db, n, { ...n, port: 9000 })).toBeNull();
	});
});

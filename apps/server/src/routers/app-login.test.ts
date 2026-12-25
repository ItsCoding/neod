import { randomBytes } from "node:crypto";
import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	createPassKeys,
	PASS_KEY_OVERLAP_MS,
	PASS_KEY_TAIL_MS,
} from "../app-login/keys.js";
import type { Context } from "../context.js";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { appPassKey, audit } from "../db/schema.js";
import { SecretStore } from "../secrets/store.js";
import { appRouter } from "./index.js";

// The owner's details for apps and the pass key, from the panel.

const T0 = 1_800_000_000_000;

let db: ReturnType<typeof openDb>;
let features: string[];
let confirmed: boolean;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	features = ["gateway", "app-login"];
	confirmed = false;
});
afterEach(() => db.$client.close());

const api = (over: Partial<Context> = {}) =>
	appRouter.createCaller({
		session: { id: "s1", ownerId: "owner-1", expiresAt: T0 + 3_600_000 },
		ip: "192.168.1.10",
		network: "lan",
		peer: "127.0.0.1",
		forwardedProto: "https",
		listener: "internal",
		origin: "https://neo.lab.example.com",
		policy: { transportMode: () => "gateway" },
		services: {
			passKeys: createPassKeys(
				db,
				new SecretStore(db, randomBytes(32), () => T0),
				() => T0,
			),
		},
		deps: {
			db,
			clock: () => T0,
			config: { features },
			auth: {
				isActive: () => true,
				consumeCritical: () => {
					if (!confirmed)
						throw new NeoError("FORBIDDEN", "Confirm with your password");
					confirmed = false;
				},
			},
		},
		csrf: { valid: () => true },
		csrfHeader: "csrf",
		...over,
	} as unknown as Context).appLogin;

const code = (error: unknown) =>
	(error as { cause?: { code?: string } }).cause?.code ??
	(error as { code?: string }).code;

const details = {
	shortName: "sam",
	email: "sam@example.com",
	displayName: "Sam",
};

const unchanged = async () => {
	await expect(api().owner.get()).resolves.toEqual({
		shortName: "owner",
		email: null,
		displayName: "",
	});
	expect(db.select().from(appPassKey).all()).toEqual([]);
};

describe("appLogin from the panel", () => {
	test("reading needs no password", async () => {
		await unchanged();
	});

	test("changing details or the key needs the password", async () => {
		await expect(api().owner.set(details)).rejects.toThrow(
			/Confirm with your password/,
		);
		await expect(api().key.rotate({ immediately: true })).rejects.toThrow(
			/Confirm with your password/,
		);
		await unchanged();

		confirmed = true;
		await expect(api().owner.set(details)).resolves.toEqual(details);
		expect(confirmed).toBe(false);
		await expect(api().owner.get()).resolves.toEqual(details);
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => [r.actor, r.action, r.ip])).toEqual([
			["owner-1", "app-login.owner.changed", "192.168.1.10"],
		]);
	});

	test("a token and an Assistant run change nothing", async () => {
		for (const over of [
			{ apiToken: { id: "t1", name: "script" } },
			{ assistant: { chatId: "c1" } },
		]) {
			confirmed = true;
			const other = api(over as Partial<Context>);
			await expect(other.owner.set(details)).rejects.toSatisfy(
				(e) => code(e) === "FORBIDDEN",
			);
			await expect(other.key.rotate({ immediately: true })).rejects.toSatisfy(
				(e) => code(e) === "FORBIDDEN",
			);
			expect(confirmed).toBe(true);
		}
		await unchanged();
	});

	test("rotating now signs from now, else from later", async () => {
		confirmed = true;
		// the first key signs at once whatever was asked: there is nothing to overlap with
		await expect(api().key.rotate({ immediately: false })).resolves.toEqual({
			signsFrom: T0,
		});
		confirmed = true;
		// a copied list is copied again once the old key has left, so the panel is told when
		await expect(api().key.rotate({ immediately: false })).resolves.toEqual({
			signsFrom: T0 + PASS_KEY_OVERLAP_MS,
			oldLeaves: T0 + PASS_KEY_OVERLAP_MS + PASS_KEY_TAIL_MS,
		});
		confirmed = true;
		await expect(api().key.rotate({ immediately: true })).resolves.toEqual({
			signsFrom: T0,
		});
		expect(db.select().from(appPassKey).all()).toHaveLength(1);
		const rows = db.select().from(audit).all();
		expect(rows.map((r) => r.action)).toEqual([
			"app-login.key.rotated",
			"app-login.key.rotated",
			"app-login.key.rotated",
		]);
		expect(rows.at(-1)?.detail).toEqual({
			kid: db.select().from(appPassKey).all()[0]?.id,
			immediately: true,
		});
	});

	test("without app-login every call is unavailable, and no password is asked", async () => {
		features = ["gateway"];
		confirmed = true;
		for (const call of [
			() => api().owner.get(),
			() => api().owner.set(details),
			() => api().key.rotate({ immediately: true }),
		])
			await expect(call()).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
		expect(confirmed).toBe(true);
	});

	test("a server that signs nothing has no key to change", async () => {
		confirmed = true;
		await expect(
			api({ services: {} as Context["services"] }).key.rotate({
				immediately: true,
			}),
		).rejects.toSatisfy((e) => code(e) === "UNAVAILABLE");
	});
});

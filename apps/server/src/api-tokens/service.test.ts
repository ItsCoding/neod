import { NeoError } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { createTokenService, type TokenService } from "./service.js";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;

let db: ReturnType<typeof openDb>;
let clock: { now: number };
let tokens: TokenService;

beforeEach(() => {
	db = openDb(":memory:");
	runMigrations(db);
	clock = { now: T0 };
	tokens = createTokenService(db, () => clock.now);
});
afterEach(() => db.$client.close());

const make = (
	name = "laptop",
	extra: Partial<Parameters<TokenService["create"]>[0]> = {},
) =>
	tokens.create({
		name,
		ceiling: "control",
		allowShell: false,
		lifetime: "90d",
		...extra,
	});

describe("create", () => {
	test("the token is neo_ + 52 lowercase base32 characters, once", () => {
		const { id, token } = make();
		expect(token).toMatch(/^neo_[a-z2-7]{52}$/);
		expect(id).toMatch(/^[0-9a-f-]{36}$/);
		expect(make("other").token).not.toBe(token);
	});

	test("stores the sha-256 of the token and no column holds the plain token", () => {
		const { id, token } = make();
		const row = db.$client
			.prepare("select * from api_token where id = ?")
			.get(id) as Record<string, unknown>;
		expect(row.hash).toMatch(/^[0-9a-f]{64}$/);
		expect(row.hash).not.toBe(token);
		for (const value of Object.values(row)) {
			expect(String(value)).not.toContain(token);
			expect(String(value)).not.toContain(token.slice(4));
		}
		expect(row.prefix).toBe(token.slice(4, 12));
		// Nothing else in the file holds it either: the call log and the audit table.
		const dump = JSON.stringify(
			db.$client.prepare("select * from api_token_call").all(),
		);
		expect(dump).not.toContain(token);
	});

	test("lifetime sets the expiry from the clock", () => {
		const expiry = (lifetime: "30d" | "90d" | "1y" | "none") => {
			const { id } = make(`t-${lifetime}`, { lifetime });
			return tokens.get(id)?.expiresAt;
		};
		expect(expiry("30d")).toBe(T0 + 30 * DAY);
		expect(expiry("90d")).toBe(T0 + 90 * DAY);
		expect(expiry("1y")).toBe(T0 + 365 * DAY);
		expect(expiry("none")).toBeNull();
	});

	test("keeps the ceiling, the shell switch and the creation time", () => {
		const { id } = make("ops", { ceiling: "always", allowShell: true });
		expect(tokens.get(id)).toMatchObject({
			name: "ops",
			ceiling: "always",
			allowShell: true,
			createdAt: T0,
			lastUsedAt: null,
			lastSource: null,
			revokedAt: null,
		});
	});

	test("the shell switch needs a ceiling of control or always", () => {
		for (const ceiling of ["read", "safe"] as const) {
			let error: unknown;
			try {
				make(`low-${ceiling}`, { ceiling, allowShell: true });
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(NeoError);
			expect(error).toMatchObject({
				code: "INVALID",
				message: "Allow shell needs the Control or Always ceiling.",
			});
		}
		expect(tokens.list()).toEqual([]);
		for (const ceiling of ["control", "always"] as const)
			expect(() =>
				make(`ok-${ceiling}`, { ceiling, allowShell: true }),
			).not.toThrow();
		expect(() => make("low-off", { ceiling: "read" })).not.toThrow();
	});

	test("a name used by an active token is a CONFLICT; after a revoke it is free", () => {
		const first = make("laptop");
		expect(() => make("laptop")).toThrow(NeoError);
		try {
			make("laptop");
		} catch (error) {
			expect(error).toMatchObject({
				code: "CONFLICT",
				message: "A token with this name exists.",
			});
		}
		tokens.revoke(first.id);
		expect(() => make("laptop")).not.toThrow();
	});
});

describe("authenticate", () => {
	test("a good token gives its row", () => {
		const { id, token } = make();
		expect(tokens.authenticate(token)?.id).toBe(id);
	});

	test("wrong, malformed and empty values give null", () => {
		const { token } = make();
		const flipped = `${token.slice(0, -1)}${token.endsWith("a") ? "b" : "a"}`;
		expect(tokens.authenticate(flipped)).toBeNull();
		expect(tokens.authenticate(token.slice(0, -1))).toBeNull();
		expect(tokens.authenticate(`${token}a`)).toBeNull();
		expect(tokens.authenticate(token.toUpperCase())).toBeNull();
		expect(tokens.authenticate(token.slice(4))).toBeNull();
		expect(tokens.authenticate("")).toBeNull();
		expect(tokens.authenticate(`neo_${"a".repeat(52)}`)).toBeNull();
	});

	test("an expired token gives null (at the instant of expiry and after)", () => {
		const { token } = make("t", { lifetime: "30d" });
		clock.now = T0 + 30 * DAY - 1;
		expect(tokens.authenticate(token)).not.toBeNull();
		clock.now = T0 + 30 * DAY;
		expect(tokens.authenticate(token)).toBeNull();
		clock.now = T0 + 31 * DAY;
		expect(tokens.authenticate(token)).toBeNull();
	});

	test("a token without a lifetime never expires", () => {
		const { token } = make("t", { lifetime: "none" });
		clock.now = T0 + 50 * 365 * DAY;
		expect(tokens.authenticate(token)).not.toBeNull();
	});

	test("a revoked token gives null", () => {
		const { id, token } = make();
		tokens.revoke(id);
		expect(tokens.authenticate(token)).toBeNull();
	});

	test("compares the hash in constant time (timingSafeEqual on the hex buffers)", async () => {
		// The lookup is by hash; the comparison that follows must not be a string `===`. The module is read for that call.
		const { readFileSync } = await import("node:fs");
		const source = readFileSync(
			new URL("./service.ts", import.meta.url),
			"utf8",
		);
		expect(source).toContain("timingSafeEqual");
	});
});

describe("revoke and isActive", () => {
	test("true once, then false; unknown is false", () => {
		const { id } = make();
		expect(tokens.revoke(id)).toBe(true);
		expect(tokens.revoke(id)).toBe(false);
		expect(tokens.revoke("nope")).toBe(false);
		expect(tokens.get(id)?.revokedAt).toBe(T0);
	});

	test("isActive: live, expired, revoked, unknown", () => {
		const live = make("a", { lifetime: "30d" });
		const gone = make("b");
		tokens.revoke(gone.id);
		expect(tokens.isActive(live.id)).toBe(true);
		expect(tokens.isActive(gone.id)).toBe(false);
		expect(tokens.isActive("nope")).toBe(false);
		clock.now = T0 + 30 * DAY;
		expect(tokens.isActive(live.id)).toBe(false);
	});
});

describe("list", () => {
	test("newest first with revoked included, states, and never the hash or the token", () => {
		const a = make("a", { lifetime: "30d" });
		clock.now = T0 + 1000;
		const b = make("b");
		clock.now = T0 + 2000;
		const c = make("c");
		tokens.revoke(b.id);
		clock.now = T0 + 31 * DAY;
		const list = tokens.list();
		expect(list.map((t) => t.name)).toEqual(["c", "b", "a"]);
		expect(list.map((t) => t.state)).toEqual(["active", "revoked", "expired"]);
		expect(list[2]?.id).toBe(a.id);
		expect(list[0]?.id).toBe(c.id);
		const json = JSON.stringify(list);
		expect(json).not.toContain("hash");
		expect(json).not.toContain(a.token);
		expect(Object.keys(list[0] ?? {}).sort()).toEqual(
			[
				"allowShell",
				"ceiling",
				"createdAt",
				"expiresAt",
				"id",
				"kind",
				"lastSource",
				"lastUsedAt",
				"name",
				"prefix",
				"revokedAt",
				"state",
			].sort(),
		);
	});
});

describe("touch", () => {
	test("sets the last use and the source", () => {
		const { id } = make();
		clock.now = T0 + 5000;
		tokens.touch(id, "10.0.0.7");
		expect(tokens.get(id)).toMatchObject({
			lastUsedAt: T0 + 5000,
			lastSource: "10.0.0.7",
		});
	});
});

describe("call log", () => {
	test("logCall keeps the newest 1000 rows of that token only", () => {
		const a = make("a");
		const b = make("b");
		for (let i = 0; i < 1005; i++) {
			clock.now = T0 + i;
			tokens.logCall({
				tokenId: a.id,
				tool: "stacks_list",
				summary: `call ${i}`,
				outcome: "ran",
				source: "10.0.0.7",
			});
		}
		for (let i = 0; i < 3; i++)
			tokens.logCall({
				tokenId: b.id,
				tool: "stacks_list",
				summary: `b ${i}`,
				outcome: "ran",
				source: "10.0.0.8",
			});
		const rows = tokens.calls(a.id, { limit: 200 });
		expect(rows).toHaveLength(200);
		const count = (id: string) =>
			db.$client
				.prepare("select count(*) from api_token_call where token_id = ?")
				.pluck()
				.get(id);
		expect(count(a.id)).toBe(1000);
		expect(count(b.id)).toBe(3);
		const summaries = db.$client
			.prepare("select summary from api_token_call where token_id = ?")
			.pluck()
			.all(a.id) as string[];
		for (let i = 0; i < 5; i++) expect(summaries).not.toContain(`call ${i}`);
		expect(summaries).toContain("call 5");
		expect(summaries).toContain("call 1004");
	});

	test("summary and reason are cut at 200 characters and stay on one line", () => {
		const { id } = make();
		tokens.logCall({
			tokenId: id,
			tool: "files_write",
			summary: `a\nb${"x".repeat(300)}`,
			outcome: "refused",
			reason: "y".repeat(300),
			source: null,
		});
		const [row] = tokens.calls(id, { limit: 1 });
		expect(row?.summary).toHaveLength(200);
		expect(row?.summary).not.toContain("\n");
		expect(row?.reason).toHaveLength(200);
		expect(row?.outcome).toBe("refused");
	});

	test("calls page newest first with `before`, the id of the last row the caller has; rows of one millisecond are neither skipped nor repeated", () => {
		const { id } = make();
		// all in one millisecond, and one older that was logged later (ids rise with the order of the writes)
		for (let i = 0; i < 7; i++)
			tokens.logCall({
				tokenId: id,
				tool: "t",
				summary: `s${i}`,
				outcome: "ran",
				source: null,
			});
		const seen: string[] = [];
		let before: number | undefined;
		for (;;) {
			const page = tokens.calls(id, { limit: 2, before });
			if (page.length === 0) break;
			seen.push(...page.map((r) => r.summary));
			before = page[page.length - 1]?.id;
		}
		expect(seen).toEqual(["s6", "s5", "s4", "s3", "s2", "s1", "s0"]);
	});

	test("calls pages newest first with `before`", () => {
		const { id } = make();
		for (let i = 0; i < 5; i++) {
			clock.now = T0 + i * 10;
			tokens.logCall({
				tokenId: id,
				tool: "t",
				summary: `s${i}`,
				outcome: "ran",
				source: null,
			});
		}
		const first = tokens.calls(id, { limit: 2 });
		expect(first.map((r) => r.summary)).toEqual(["s4", "s3"]);
		const next = tokens.calls(id, { limit: 2, before: first[1]?.id });
		expect(next.map((r) => r.summary)).toEqual(["s2", "s1"]);
		const last = tokens.calls(id, { limit: 2, before: next[1]?.id });
		expect(last.map((r) => r.summary)).toEqual(["s0"]);
		expect(Object.keys(first[0] ?? {}).sort()).toEqual(
			["at", "id", "outcome", "reason", "source", "summary", "tool"].sort(),
		);
	});
});

describe("expiringSoon and expired", () => {
	test("only tokens that are not revoked, by their expiry", () => {
		const soon = make("soon", { lifetime: "30d" });
		const later = make("later", { lifetime: "90d" });
		make("never", { lifetime: "none" });
		const revoked = make("revoked", { lifetime: "30d" });
		tokens.revoke(revoked.id);
		clock.now = T0 + 24 * DAY;
		expect(tokens.expiringSoon(7 * DAY).map((t) => t.id)).toEqual([soon.id]);
		expect(tokens.expired()).toEqual([]);
		clock.now = T0 + 31 * DAY;
		expect(tokens.expiringSoon(7 * DAY)).toEqual([]);
		expect(tokens.expired().map((t) => t.id)).toEqual([soon.id]);
		clock.now = T0 + 91 * DAY;
		expect(
			tokens
				.expired()
				.map((t) => t.id)
				.sort(),
		).toEqual([later.id, soon.id].sort());
	});
});

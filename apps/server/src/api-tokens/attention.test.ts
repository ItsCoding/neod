import { AttentionItem } from "@neo/shared";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runMigrations } from "../db/migrate.js";
import { openDb } from "../db/open.js";
import { tokenAttention } from "./attention.js";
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

const make = (name: string, lifetime: "30d" | "90d" | "1y" | "none" = "30d") =>
	tokens.create({ name, ceiling: "control", allowShell: false, lifetime });

describe("tokenAttention", () => {
	test("a computer's token for Memory is not an API token of the settings page: no item", () => {
		tokens.create({
			name: "memory:d-1",
			ceiling: "read",
			allowShell: false,
			lifetime: "30d",
			kind: "memory-device",
		});
		expect(tokenAttention(tokens, T0 + 25 * DAY)).toEqual([]);
		expect(tokenAttention(tokens, T0 + 40 * DAY)).toEqual([]);
	});

	test("8 days before the expiry there is nothing; 7 days before there is an expiring item", () => {
		make("laptop");
		const expiry = T0 + 30 * DAY;
		expect(tokenAttention(tokens, expiry - 8 * DAY)).toEqual([]);
		const items = tokenAttention(tokens, expiry - 7 * DAY);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: expect.stringMatching(/^api-token-expiring:/),
			level: "warn",
			title: `API token laptop expires on ${new Date(expiry).toLocaleDateString("sv-SE")}`,
			href: "/settings/keys#api-tokens",
		});
	});

	test("the date is the host's local date, not the UTC one (review m-7)", () => {
		const before = process.env.TZ;
		try {
			process.env.TZ = "America/Los_Angeles";
			// 23:30 on 10 December in Los Angeles is 07:30 on 11 December UTC
			const expiry = Date.UTC(2026, 11, 11, 7, 30);
			clock.now = expiry - 30 * DAY;
			make("laptop");
			const [item] = tokenAttention(tokens, expiry - 2 * DAY);
			expect(item?.title).toBe("API token laptop expires on 2026-12-10");
			process.env.TZ = "Pacific/Auckland";
			const [again] = tokenAttention(tokens, expiry - 2 * DAY);
			// 20:30 on 11 December in Auckland (UTC+13)
			expect(again?.title).toBe("API token laptop expires on 2026-12-11");
		} finally {
			if (before === undefined) delete process.env.TZ;
			else process.env.TZ = before;
		}
	});

	test("an item is keyed on the token id and parses as an attention item", () => {
		const { id } = make("laptop");
		const [item] = tokenAttention(tokens, T0 + 29 * DAY);
		expect(item?.id).toBe(`api-token-expiring:${id}`);
		expect(AttentionItem.safeParse(item).success).toBe(true);
	});

	test("after the expiry the item says it has expired, and only that one", () => {
		const { id } = make("laptop");
		const items = tokenAttention(tokens, T0 + 30 * DAY + 1);
		expect(items).toHaveLength(1);
		expect(items[0]).toMatchObject({
			id: `api-token-expired:${id}`,
			title: "API token laptop has expired",
			href: "/settings/keys#api-tokens",
		});
		expect(AttentionItem.safeParse(items[0]).success).toBe(true);
	});

	test("revoking the token clears the item, expiring or expired", () => {
		const { id } = make("laptop");
		expect(tokenAttention(tokens, T0 + 29 * DAY)).toHaveLength(1);
		tokens.revoke(id);
		expect(tokenAttention(tokens, T0 + 29 * DAY)).toEqual([]);
		expect(tokenAttention(tokens, T0 + 40 * DAY)).toEqual([]);
	});

	test("a token without a lifetime never produces an item", () => {
		make("forever", "none");
		expect(tokenAttention(tokens, T0 + 5000 * DAY)).toEqual([]);
	});

	test("several tokens: one item each, by name", () => {
		make("b-token");
		make("a-token");
		make("fine", "1y");
		const items = tokenAttention(tokens, T0 + 31 * DAY);
		expect(items.map((i) => i.title)).toEqual([
			"API token a-token has expired",
			"API token b-token has expired",
		]);
	});
});

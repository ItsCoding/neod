import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { deleteWildcardRecord, upsertWildcardRecord } from "./cloudflare.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const NAME = "*.lab.example.test";
let fake: FakeCloudflare;
let zoneId: string;

beforeEach(async () => {
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: { [TOKEN]: {}, noedit: { dnsEdit: false } },
	});
	zoneId = [...fake.zones.values()][0] as string;
});
afterEach(async () => {
	await fake.close();
});

const upsert = (ip: string, token = TOKEN, name = NAME) =>
	upsertWildcardRecord(token, zoneId, name, ip, { api: fake.api });
const remove = (token = TOKEN, name = NAME) =>
	deleteWildcardRecord(token, zoneId, name, { api: fake.api });
const records = () => fake.records.get(zoneId) ?? [];

describe("public wildcard record", () => {
	test("creates one non-proxied A record for the wildcard with the LAN address", async () => {
		await upsert("192.168.1.5");
		expect(records()).toHaveLength(1);
		expect(records()[0]).toMatchObject({
			type: "A",
			name: NAME,
			content: "192.168.1.5",
			proxied: false,
			ttl: 300,
		});
	});

	test("a second call updates the record in place and removes duplicates", async () => {
		await upsert("192.168.1.5");
		records().push({
			id: "ab".repeat(16),
			type: "A",
			name: NAME,
			content: "10.0.0.1",
		});
		await upsert("192.168.1.9");
		expect(records()).toHaveLength(1);
		expect(records()[0]?.content).toBe("192.168.1.9");
	});

	test("delete removes the wildcard and nothing else", async () => {
		await upsert("192.168.1.5");
		records().push(
			{
				id: "cd".repeat(16),
				type: "A",
				name: "neo.lab.example.test",
				content: "1.2.3.4",
			},
			{
				id: "ef".repeat(16),
				type: "A",
				name: "*.other.example.test",
				content: "1.2.3.5",
			},
			{ id: "01".repeat(16), type: "TXT", name: NAME, content: "keep" },
		);
		expect(await remove()).toBe(1);
		expect(records().map((r) => `${r.type} ${r.name}`)).toEqual([
			"A neo.lab.example.test",
			"A *.other.example.test",
			"TXT *.lab.example.test",
		]);
	});

	test("delete with nothing there is zero, not an error", async () => {
		expect(await remove()).toBe(0);
	});

	test.each([
		["a public address", "8.8.8.8"],
		["a tailscale address", "100.64.0.7"],
		["loopback", "127.0.0.1"],
		["a name", "example.com"],
		["IPv6", "fd00::1"],
		["a newline", "192.168.1.5\n"],
	])("only a private IPv4 address is published: %s refused", async (_n, ip) => {
		await expect(upsert(ip)).rejects.toMatchObject({ code: "INVALID" });
		expect(fake.requests).toEqual([]);
	});

	test.each([
		["a plain host", "neo.lab.example.test"],
		["a wildcard in the middle", "a.*.example.test"],
		["two wildcards", "*.*.example.test"],
		["a bare wildcard", "*.test"],
		["a space", "*.lab example.test"],
		["an uppercase name", "*.LAB.example.test"],
		["a placeholder", "*.{env.X}.example.test"],
		["a trailing dot", "*.lab.example.test."],
	])(
		"only a wildcard of a plain name is touched: %s refused",
		async (_n, name) => {
			await expect(upsert("192.168.1.5", TOKEN, name)).rejects.toMatchObject({
				code: "INVALID",
			});
			await expect(remove(TOKEN, name)).rejects.toMatchObject({
				code: "INVALID",
			});
			expect(fake.requests).toEqual([]);
		},
	);

	test("a token that cannot edit DNS is told so, and nothing is left behind", async () => {
		await expect(upsert("192.168.1.5", "noedit")).rejects.toMatchObject({
			code: "INVALID",
		});
		expect(records()).toEqual([]);
	});

	test("the token is only in the Authorization header", async () => {
		await upsert("192.168.1.5");
		for (const r of fake.requests) {
			expect(r.path).not.toContain(TOKEN);
			expect(r.authorization).toBe(`Bearer ${TOKEN}`);
		}
	});

	test("a zone id that is not hex is refused before any request", async () => {
		await expect(
			upsertWildcardRecord(TOKEN, "../../x", NAME, "192.168.1.5", {
				api: fake.api,
			}),
		).rejects.toMatchObject({ code: "INVALID" });
		expect(fake.requests).toEqual([]);
	});
});

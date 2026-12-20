import {
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
	type FakeCloudflare,
	startFakeCloudflare,
} from "../../../../tests/fakes/fake-cloudflare.js";
import { checkCloudflareToken, zoneCandidates } from "./cloudflare.js";
import { removeTokenFile, writeTokenFile } from "./token.js";

const TOKEN = "cf_token_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789";
const ACCOUNT_TOKEN = "cfat_ABCDEFGHIJKLMNOPQRSTUVWXYZ_0123456789ab";
let fake: FakeCloudflare;
let dir: string;

beforeEach(async () => {
	fake = await startFakeCloudflare({
		zones: ["example.test"],
		tokens: {
			[TOKEN]: {},
			nozone: { zoneRead: false },
			noedit: { dnsEdit: false },
			off: { active: false },
			[ACCOUNT_TOKEN]: { kind: "account" },
			"account-off": { kind: "account", active: false },
			"account-blind": { kind: "account", accountRead: false },
			"account-nozone": { kind: "account", zoneRead: false },
			"account-noedit": { kind: "account", dnsEdit: false },
		},
	});
	dir = mkdtempSync(join(tmpdir(), "neo-token-test-"));
});
afterEach(async () => {
	await fake.close();
	rmSync(dir, { recursive: true, force: true });
});

const check = (token: string, base = "example.test") =>
	checkCloudflareToken(token, base, { api: fake.api });

describe("checkCloudflareToken", () => {
	test("a good token gives the zone and leaves no record behind", async () => {
		const result = await check(TOKEN);
		expect(result.zone).toBe("example.test");
		expect(result.zoneId).toMatch(/^[a-f0-9]{32}$/);
		expect([...fake.records.values()].flat()).toEqual([]);
		// a TXT record was created under the sub-domain and deleted again
		const methods = fake.requests.map((r) => r.method);
		expect(methods).toContain("POST");
		expect(methods).toContain("DELETE");
	});

	test("the check record is named _neo-check-<8 hex>.<sub>.<base>", async () => {
		await check(TOKEN, "example.test");
		expect(fake.created).toHaveLength(1);
		expect(fake.created[0]?.type).toBe("TXT");
		expect(fake.created[0]?.name).toMatch(
			/^_neo-check-[0-9a-f]{8}\.lab\.example\.test$/,
		);
	});

	test("an inactive token", async () => {
		await expect(check("off")).rejects.toThrow("The token is not active");
	});

	test("a token the API does not know is not active either", async () => {
		await expect(check("unknown-token")).rejects.toThrow(
			"The token is not active",
		);
	});

	test("a user token is verified at /user/tokens/verify only", async () => {
		await check(TOKEN);
		const verifies = fake.requests.filter((r) => r.path.includes("/verify"));
		expect(verifies.map((r) => r.path)).toEqual([
			"/client/v4/user/tokens/verify",
		]);
	});

	test("an account-owned token is verified at its account's endpoint", async () => {
		const result = await check(ACCOUNT_TOKEN);
		expect(result.zone).toBe("example.test");
		const paths = fake.requests.map((r) => r.path);
		expect(paths.slice(0, 3)).toEqual([
			"/client/v4/user/tokens/verify",
			"/client/v4/accounts",
			`/client/v4/accounts/${fake.accountId}/tokens/verify`,
		]);
		expect([...fake.records.values()].flat()).toEqual([]);
	});

	test("an account token never travels in a path or in an error", async () => {
		for (const r of (await check(ACCOUNT_TOKEN), fake.requests)) {
			expect(r.authorization).toBe(`Bearer ${ACCOUNT_TOKEN}`);
			expect(r.path).not.toContain(ACCOUNT_TOKEN);
		}
		const error = await check("account-off").catch((e: unknown) => e as Error);
		expect(error).toMatchObject({ code: "INVALID" });
		expect((error as Error).message).toContain("The token is not active");
		expect((error as Error).message).not.toContain("account-off");
	});

	test("a disabled account token is not active", async () => {
		await expect(check("account-off")).rejects.toThrow(
			"The token is not active",
		);
	});

	test("an account token that cannot list its account gets an actionable message", async () => {
		const error = await check("account-blind").catch(
			(e: unknown) => e as Error,
		);
		expect(error).toMatchObject({ code: "INVALID" });
		expect((error as Error).message).toContain("Account Settings: Read");
		expect((error as Error).message).toContain("user token");
	});

	test("an account token without zone read or DNS edit says so", async () => {
		await expect(check("account-nozone")).rejects.toThrow(
			"The token cannot read the zone example.test",
		);
		await expect(check("account-noedit")).rejects.toThrow(
			"The token cannot edit DNS records in example.test",
		);
	});

	test("a token without zone read", async () => {
		await expect(check("nozone")).rejects.toThrow(
			"The token cannot read the zone example.test",
		);
	});

	test("a domain whose zone the token does not list", async () => {
		await expect(check(TOKEN, "other.example")).rejects.toThrow(
			"The token cannot read the zone other.example",
		);
	});

	test("a base domain below the zone finds the parent zone", async () => {
		const result = await check(TOKEN, "home.example.test");
		expect(result.zone).toBe("example.test");
	});

	test("a token without DNS edit (TXT create 403)", async () => {
		await expect(check("noedit")).rejects.toThrow(
			"The token cannot edit DNS records in example.test",
		);
	});

	test("the check TXT is deleted even when the delete of a previous one failed", async () => {
		const zoneId = fake.zones.get("example.test") as string;
		fake.records.set(zoneId, [
			{
				id: "a".repeat(32),
				type: "TXT",
				name: "_neo-check-deadbeef.lab.example.test",
				content: "old",
			},
		]);
		fake.failDelete.add("_neo-check-deadbeef.lab.example.test");
		const result = await check(TOKEN);
		expect(result.zone).toBe("example.test");
		// the old one is still there (its delete failed), the new one is gone
		expect(fake.records.get(zoneId)?.map((r) => r.name)).toEqual([
			"_neo-check-deadbeef.lab.example.test",
		]);
	});

	test("an unreachable API is UNAVAILABLE and the message does not repeat the token", async () => {
		await fake.close();
		const error = await check(TOKEN).catch((e: unknown) => e as Error);
		expect(error).toMatchObject({ code: "UNAVAILABLE" });
		expect((error as Error).message).not.toContain(TOKEN);
		fake = await startFakeCloudflare();
	});

	test("the token is sent in the Authorization header and never in a path", async () => {
		await check(TOKEN);
		for (const r of fake.requests) {
			expect(r.authorization).toBe(`Bearer ${TOKEN}`);
			expect(r.path).not.toContain(TOKEN);
		}
	});

	test("zoneCandidates", () => {
		expect(zoneCandidates("a.b.example.com")).toEqual([
			"a.b.example.com",
			"b.example.com",
			"example.com",
		]);
		expect(zoneCandidates("example.com")).toEqual(["example.com"]);
	});
});

describe("the token file", () => {
	test("is written 0640 with the token and nothing else, no temporary file stays", () => {
		const file = join(dir, "caddy", "cf-dns-token");
		writeTokenFile(file, TOKEN);
		expect(readFileSync(file, "utf8")).toBe(TOKEN);
		expect(statSync(file).mode & 0o777).toBe(0o640);
		expect(readdirSync(join(dir, "caddy"))).toEqual(["cf-dns-token"]);
	});

	test("a second write replaces the first atomically (the old file is renamed over)", () => {
		const file = join(dir, "t");
		writeTokenFile(file, TOKEN);
		const before = statSync(file).ino;
		writeTokenFile(file, `${TOKEN}_2`);
		expect(readFileSync(file, "utf8")).toBe(`${TOKEN}_2`);
		expect(statSync(file).ino).not.toBe(before);
		expect(statSync(file).mode & 0o777).toBe(0o640);
	});

	test("a value that is not a token is refused before anything is written", () => {
		const file = join(dir, "t");
		for (const bad of [
			"short",
			`${TOKEN}\n`,
			`${TOKEN}{file./etc/passwd}`,
			`${TOKEN} x`,
		]) {
			expect(() => writeTokenFile(file, bad)).toThrow();
		}
		expect(existsSync(file)).toBe(false);
	});

	test("removeTokenFile removes it and is quiet when it is absent", () => {
		const file = join(dir, "t");
		writeTokenFile(file, TOKEN);
		removeTokenFile(file);
		expect(existsSync(file)).toBe(false);
		expect(() => removeTokenFile(file)).not.toThrow();
	});
});

import { describe, expect, test } from "vitest";
import {
	OidcClientInput,
	PasskeyVerifyAsk,
	RECORD_MODELS,
	RecordModel,
	RecordPut,
	RedirectUri,
	SIGNIN_ID,
	SignInAccount,
	SignInConfig,
	SignInEvent,
} from "./signin-provider.js";

const config = {
	hostname: "signin.example.com",
	rpId: "example.com",
	version: "1",
	keys: [{ kty: "RSA" }],
	clients: ["app-one"],
};

describe("what the public sign-in and neod say to each other", () => {
	test("a configuration has a key, and nothing beside what is named", () => {
		expect(SignInConfig.safeParse(config).success).toBe(true);
		expect(SignInConfig.safeParse({ ...config, keys: [] }).success).toBe(false);
		expect(SignInConfig.safeParse({ ...config, token: "x" }).success).toBe(
			false,
		);
		expect(
			SignInAccount.safeParse({
				sub: "p1",
				email: "sam@example.com",
				name: "Sam",
				preferred_username: "sam",
				groups: ["owner"],
				role: "admin",
			}).success,
		).toBe(false);
	});

	test("an id is a plain word, never a way to another address", () => {
		for (const id of ["a", "A-b_9", "x".repeat(128)])
			expect(SIGNIN_ID.test(id), id).toBe(true);
		for (const id of ["", "..", "a/b", "a?b", "a%2f", "x".repeat(129), "a b"])
			expect(SIGNIN_ID.test(id), id).toBe(false);
		expect(
			PasskeyVerifyAsk.safeParse({
				interaction: "../config",
				client: "c",
				response: {},
			}).success,
		).toBe(false);
	});

	test("only the four kinds of record go to neod, each with a time to live", () => {
		expect(RECORD_MODELS).toEqual([
			"Session",
			"Grant",
			"AuthorizationCode",
			"AccessToken",
		]);
		expect(RecordModel.safeParse("Interaction").success).toBe(false);
		expect(RecordPut.safeParse({ payload: {}, expiresIn: 60 }).success).toBe(
			true,
		);
		expect(RecordPut.safeParse({ payload: {}, expiresIn: 0 }).success).toBe(
			false,
		);
		expect(RecordPut.safeParse({ payload: {} }).success).toBe(false);
	});

	test("an event names a reason from the list", () => {
		expect(SignInEvent.safeParse({ reason: "limit-passkey" }).success).toBe(
			true,
		);
		expect(SignInEvent.safeParse({ reason: "anything else" }).success).toBe(
			false,
		);
	});
});

describe("an app registered by hand", () => {
	test("only exact https addresses", () => {
		for (const good of [
			"https://app.example.com/callback",
			"https://app.example.com/",
			"https://app.example.com:8443/o/oauth2?from=neod",
			"https://192.168.1.20/callback",
		])
			expect(RedirectUri.safeParse(good).success, good).toBe(true);
		for (const bad of [
			"",
			"app.example.com/callback",
			"/callback",
			"http://app.example.com/callback",
			"myapp://callback",
			"javascript:alert(1)",
			"https://*.example.com/callback",
			"https://app.example.com/*",
			"https://app.example.com/callback#x",
			"https://app.example.com/callback#",
			"https://a@app.example.com/callback",
			"https://a:b@app.example.com/callback",
			"https://App.Example.com/callback",
			"HTTPS://app.example.com/callback",
			"https://app.example.com./callback",
			"https://app.example.com:443/callback",
			"https://app.example.com/a/../callback",
			"https://app.example.com",
			" https://app.example.com/callback",
			`https://app.example.com/${"a".repeat(2000)}`,
		])
			expect(RedirectUri.safeParse(bad).success, bad).toBe(false);
	});

	test("has a name and one to five addresses", () => {
		const uri = "https://app.example.com/callback";
		const input = { name: " Photos ", redirectUris: [uri] };
		expect(OidcClientInput.parse(input).name).toBe("Photos");
		for (const bad of [
			{ ...input, name: " " },
			{ ...input, name: "a".repeat(61) },
			{ ...input, redirectUris: [] },
			{ ...input, redirectUris: Array(6).fill(uri) },
			{ ...input, more: true },
		])
			expect(OidcClientInput.safeParse(bad).success).toBe(false);
	});
});

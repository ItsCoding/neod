import { describe, expect, test } from "vitest";
import {
	PasskeyVerifyAsk,
	RECORD_MODELS,
	RecordModel,
	RecordPut,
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

import { runInNewContext } from "node:vm";
import {
	verifyAuthenticationResponse,
	verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { describe, expect, test, vi } from "vitest";
import { createSoftAuthenticator } from "../../test/webauthn.js";
import { SIGNIN_SCRIPT } from "./script.js";

const ORIGIN = "https://signin.example.com";
const RP_ID = "example.com";
const CHALLENGE = Buffer.from("a challenge of neod's, once only").toString(
	"base64url",
);

const bytes = (text: string) =>
	new Uint8Array(Buffer.from(text, "base64url")).buffer;
const text = (data: ArrayBuffer | Uint8Array) =>
	Buffer.from(data as Uint8Array).toString("base64url");

/** A page with these buttons, on which the script runs. `answers` is what each path of the service answers. */
function page(
	buttons: ("signin" | "signout")[],
	answers: Record<string, { status: number; body?: unknown }>,
	get: (options: { publicKey: Record<string, unknown> }) => Promise<unknown>,
) {
	const posted: { path: string; body: unknown }[] = [];
	const went: string[] = [];
	const clicks = new Map<string, () => Promise<void>>();
	const status = { textContent: "" };
	const element = (id: string) => ({
		disabled: false,
		style: {},
		addEventListener: (_: string, run: () => Promise<void>) =>
			clicks.set(id, run),
	});
	const known = new Map<string, unknown>([
		["status", status],
		...buttons.map((id) => [id, element(id)] as const),
	]);
	runInNewContext(SIGNIN_SCRIPT, {
		atob,
		btoa,
		Uint8Array,
		document: { getElementById: (id: string) => known.get(id) ?? null },
		navigator: { credentials: { get } },
		location: {
			pathname: "/interaction/abc",
			assign: (to: string) => went.push(to),
			reload: () => went.push("reload"),
		},
		fetch: async (path: string, init: { body: string }) => {
			posted.push({ path, body: JSON.parse(init.body) });
			const answer = answers[path] ?? { status: 404 };
			return {
				ok: answer.status < 300,
				status: answer.status,
				json: async () => answer.body,
			};
		},
	});
	const click = (id: string) => clicks.get(id)?.();
	return { posted, went, status, click };
}

async function registered() {
	const authenticator = createSoftAuthenticator();
	const response = authenticator.register(
		{
			challenge: CHALLENGE,
			rp: { id: RP_ID, name: "neod" },
			user: {
				id: Buffer.from("person-sam").toString("base64url"),
				name: "sam",
				displayName: "Sam",
			},
			pubKeyCredParams: [{ type: "public-key", alg: -7 }],
		},
		{ origin: ORIGIN },
	);
	const done = await verifyRegistrationResponse({
		response,
		expectedChallenge: CHALLENGE,
		expectedOrigin: ORIGIN,
		expectedRPID: RP_ID,
	});
	if (!done.registrationInfo) throw new Error("not registered");
	return { authenticator, credential: done.registrationInfo.credential };
}

describe("/signin.js", () => {
	test("sends the passkey's answer in the shape neod verifies", async () => {
		const { authenticator, credential } = await registered();
		const options = {
			challenge: CHALLENGE,
			rpId: RP_ID,
			userVerification: "required",
			allowCredentials: [{ id: credential.id, type: "public-key" }],
		};
		/** The browser's part: bytes in, bytes out. */
		const get = vi.fn(
			async ({ publicKey }: { publicKey: Record<string, unknown> }) => {
				const [allowed] = publicKey.allowCredentials as { id: Uint8Array }[];
				expect(text(allowed?.id as Uint8Array)).toBe(credential.id);
				const made = authenticator.assert(
					{ rpId: RP_ID, challenge: text(publicKey.challenge as Uint8Array) },
					{ origin: ORIGIN },
				);
				return {
					id: made.id,
					rawId: bytes(made.rawId),
					type: made.type,
					authenticatorAttachment: made.authenticatorAttachment,
					getClientExtensionResults: () => ({}),
					response: {
						clientDataJSON: bytes(made.response.clientDataJSON),
						authenticatorData: bytes(made.response.authenticatorData),
						signature: bytes(made.response.signature),
						userHandle: bytes(made.response.userHandle as string),
					},
				};
			},
		);
		const shown = page(
			["signin"],
			{
				"/interaction/abc/options": { status: 200, body: options },
				"/interaction/abc/verify": {
					status: 200,
					body: { redirectTo: "/authorize/abc" },
				},
			},
			get,
		);
		await shown.click("signin");

		expect(shown.went).toEqual(["/authorize/abc"]);
		const sent = (shown.posted[1]?.body as { response?: unknown } | undefined)
			?.response;
		const verified = await verifyAuthenticationResponse({
			response: sent as Parameters<
				typeof verifyAuthenticationResponse
			>[0]["response"],
			expectedChallenge: CHALLENGE,
			expectedOrigin: ORIGIN,
			expectedRPID: RP_ID,
			credential,
		});
		expect(verified.verified).toBe(true);
		expect(sent).toMatchObject({
			response: {
				userHandle: Buffer.from("person-sam").toString("base64url"),
			},
		});
	});

	test.each([
		[
			{ status: 403, body: { reason: "no-access" } },
			"You may not use this app.",
		],
		[
			{ status: 403, body: { reason: "passkey" } },
			"That passkey did not work.",
		],
		[{ status: 429 }, "Too many tries. Wait a while and try again."],
		[
			{ status: 503 },
			"Signing in did not work. Try again, or start again from the app.",
		],
	])("says why neod refused: %o", async (answer, said) => {
		const shown = page(
			["signin"],
			{
				"/interaction/abc/options": {
					status: 200,
					body: { challenge: CHALLENGE },
				},
				"/interaction/abc/verify": answer,
			},
			async () => ({
				id: "a",
				rawId: new ArrayBuffer(1),
				type: "public-key",
				getClientExtensionResults: () => ({}),
				response: {
					clientDataJSON: new ArrayBuffer(1),
					authenticatorData: new ArrayBuffer(1),
					signature: new ArrayBuffer(1),
				},
			}),
		);
		await shown.click("signin");
		expect(shown.status.textContent).toBe(said);
		expect(shown.went).toEqual([]);
	});

	test("the sign-out button posts and reloads", async () => {
		const shown = page(
			["signout"],
			{ "/signout": { status: 200, body: {} } },
			async () => null,
		);
		await shown.click("signout");
		expect(shown.posted).toEqual([{ path: "/signout", body: {} }]);
		expect(shown.went).toEqual(["reload"]);
	});
});

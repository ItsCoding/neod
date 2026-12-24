import {
	PASSKEY_CANCELLED,
	PASSKEY_EXISTS,
	type PasskeyStatus,
} from "@neo/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	addPasskey,
	confirmWithPasskey,
	passkeyBlockedReason,
	passkeyErrorText,
	passkeyWorksHere,
	signInWithPasskey,
} from "./passkey";

const api = vi.hoisted(() => ({
	auth: {
		passkeyOptions: { mutate: vi.fn() },
		loginPasskey: { mutate: vi.fn() },
		confirmPasskeyOptions: { mutate: vi.fn() },
		confirmPasskey: { mutate: vi.fn() },
	},
	passkeys: {
		registerOptions: { mutate: vi.fn() },
		register: { mutate: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const webauthn = vi.hoisted(() => ({
	supported: true,
	startAuthentication: vi.fn(),
	startRegistration: vi.fn(),
	cancelCeremony: vi.fn(),
}));
vi.mock("@simplewebauthn/browser", () => ({
	browserSupportsWebAuthn: () => webauthn.supported,
	startAuthentication: webauthn.startAuthentication,
	startRegistration: webauthn.startRegistration,
	WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
}));

const status = (over: Partial<PasskeyStatus> = {}): PasskeyStatus => ({
	// The jsdom page is at `localhost`.
	rpId: "localhost",
	usable: true,
	passwordOff: false,
	passwordless: false,
	withCode: false,
	...over,
});
const OPTIONS = { challenge: "c".repeat(43) };

beforeEach(() => {
	webauthn.supported = true;
	for (const fn of [
		webauthn.startAuthentication,
		webauthn.startRegistration,
		...Object.values(api.auth).map((c) => c.mutate),
		...Object.values(api.passkeys).map((c) => c.mutate),
	])
		fn.mockReset();
});

describe("passkeyWorksHere", () => {
	it("needs a working passkey, browser support and a page at or under the RP ID", () => {
		expect(passkeyWorksHere(status())).toBe(true);
		expect(passkeyWorksHere(undefined)).toBe(false);
		expect(passkeyWorksHere(status({ usable: false }))).toBe(false);
		expect(passkeyWorksHere(status({ rpId: null }))).toBe(false);
		expect(passkeyWorksHere(status({ rpId: "example.test" }))).toBe(false);
		// `localhost` is not "under" `host`: a suffix needs the dot.
		expect(passkeyWorksHere(status({ rpId: "ocalhost" }))).toBe(false);
		webauthn.supported = false;
		expect(passkeyWorksHere(status())).toBe(false);
	});

	it("passkeyBlockedReason says why", () => {
		expect(passkeyBlockedReason(status())).toBeUndefined();
		expect(passkeyBlockedReason(status({ rpId: "example.test" }))).toBe(
			"wrong-address",
		);
		webauthn.supported = false;
		expect(passkeyBlockedReason(status())).toBe("no-browser-support");
	});
});

describe("the ceremonies", () => {
	it("signInWithPasskey: options, prompt, loginPasskey", async () => {
		api.auth.passkeyOptions.mutate.mockResolvedValue(OPTIONS);
		webauthn.startAuthentication.mockResolvedValue({ id: "cred" });
		api.auth.loginPasskey.mutate.mockResolvedValue({ kind: "session" });
		await expect(signInWithPasskey()).resolves.toEqual({ kind: "session" });
		expect(webauthn.startAuthentication).toHaveBeenCalledWith({
			optionsJSON: OPTIONS,
		});
		expect(api.auth.loginPasskey.mutate).toHaveBeenCalledWith({
			challenge: OPTIONS.challenge,
			response: { id: "cred" },
		});
	});

	it("an ended try closes the prompt that is open and sends no answer", async () => {
		api.auth.passkeyOptions.mutate.mockResolvedValue(OPTIONS);
		let answer!: (value: unknown) => void;
		webauthn.startAuthentication.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		webauthn.cancelCeremony.mockReset();
		const controller = new AbortController();
		const tried = signInWithPasskey({ signal: controller.signal });
		await vi.waitFor(() =>
			expect(webauthn.startAuthentication).toHaveBeenCalled(),
		);
		controller.abort();
		expect(webauthn.cancelCeremony).toHaveBeenCalledTimes(1);
		answer({ id: "cred" });
		await expect(tried).rejects.toMatchObject({ name: "AbortError" });
		expect(api.auth.loginPasskey.mutate).not.toHaveBeenCalled();
	});

	it("confirmWithPasskey sends the code only when there is one", async () => {
		api.auth.confirmPasskeyOptions.mutate.mockResolvedValue(OPTIONS);
		webauthn.startAuthentication.mockResolvedValue({ id: "cred" });
		api.auth.confirmPasskey.mutate.mockResolvedValue({ csrfToken: "t" });
		await confirmWithPasskey();
		expect(api.auth.confirmPasskey.mutate).toHaveBeenLastCalledWith({
			challenge: OPTIONS.challenge,
			response: { id: "cred" },
		});
		await confirmWithPasskey("123456");
		expect(api.auth.confirmPasskey.mutate).toHaveBeenLastCalledWith({
			challenge: OPTIONS.challenge,
			response: { id: "cred" },
			code: "123456",
		});
	});

	it("addPasskey takes its options from the caller's call (which may confirm first)", async () => {
		webauthn.startRegistration.mockResolvedValue({ id: "new" });
		api.passkeys.register.mutate.mockResolvedValue({ id: "p1" });
		const getOptions = vi.fn().mockResolvedValue(OPTIONS);
		await expect(addPasskey("iPhone", getOptions)).resolves.toEqual({
			id: "p1",
		});
		expect(getOptions).toHaveBeenCalledTimes(1);
		expect(api.passkeys.register.mutate).toHaveBeenCalledWith({
			name: "iPhone",
			challenge: OPTIONS.challenge,
			response: { id: "new" },
		});
		// Without one it asks the server itself.
		api.passkeys.registerOptions.mutate.mockResolvedValue(OPTIONS);
		await addPasskey("Key");
		expect(api.passkeys.registerOptions.mutate).toHaveBeenCalledTimes(1);
	});
});

describe("passkeyErrorText", () => {
	const named = (name: string, message = "x") =>
		Object.assign(new Error(message), { name });

	it("maps the browser's errors to the sentences", () => {
		expect(passkeyErrorText(named("NotAllowedError"))).toBe(PASSKEY_CANCELLED);
		expect(passkeyErrorText(named("AbortError"))).toBe(PASSKEY_CANCELLED);
		expect(passkeyErrorText(named("InvalidStateError"))).toBe(PASSKEY_EXISTS);
	});

	it("keeps a server error's message and has a fallback", () => {
		expect(passkeyErrorText(new Error("That passkey did not work."))).toBe(
			"That passkey did not work.",
		);
		expect(passkeyErrorText("odd")).toBe("Something went wrong.");
	});
});

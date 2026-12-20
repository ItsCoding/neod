import {
	PASSKEY_CANCELLED,
	PASSKEY_EXISTS,
	type PasskeyStatus,
	type PasskeyView,
} from "@neo/shared";
import {
	browserSupportsWebAuthn,
	startAuthentication,
	startRegistration,
} from "@simplewebauthn/browser";
import { trpcClient } from "@/lib/trpc";

/** What a sign-in step answers (`auth.login`, `auth.loginTotp`, `auth.loginPasskey`): the next step, or the session. */
export type SignInAnswer =
	| { kind: "session"; csrfToken: string }
	| { kind: "code"; challenge: string }
	| {
			kind: "approval";
			challenge: string;
			via: "button" | "cli";
			expiresAt: number;
	  };

/** True when this page's address is the RP ID or under it: the only place a passkey of that RP ID can be used. */
export function underRp(rpId: string | null | undefined): boolean {
	if (!rpId) return false;
	const host = location.hostname;
	return host === rpId || host.endsWith(`.${rpId}`);
}

/**
 * Whether the passkey button can work on this page: a passkey works for the RP ID (the server says so), the browser has WebAuthn and
 * the address is the RP ID or under it (a passkey made for the base domain cannot be used on a plain address or over a tunnel).
 */
export function passkeyWorksHere(status: PasskeyStatus | undefined): boolean {
	return (
		status?.usable === true && browserSupportsWebAuthn() && underRp(status.rpId)
	);
}

/** Why the button is missing where a passkey is the only way in (password and code are off here), or undefined when it works. */
export function passkeyBlockedReason(
	status: PasskeyStatus | undefined,
): "no-browser-support" | "wrong-address" | undefined {
	if (!status || passkeyWorksHere(status)) return undefined;
	if (!browserSupportsWebAuthn()) return "no-browser-support";
	return "wrong-address";
}

/** Sign in: the options, the browser's prompt, then the answer of `auth.loginPasskey` (a session, the code step or an approval wait). */
export async function signInWithPasskey(): Promise<SignInAnswer> {
	const optionsJSON = await trpcClient.auth.passkeyOptions.mutate();
	const response = await startAuthentication({
		optionsJSON: asRequest(optionsJSON),
	});
	return (await trpcClient.auth.loginPasskey.mutate({
		challenge: optionsJSON.challenge,
		response: response as never,
	})) as SignInAnswer;
}

/** Confirm a critical call with a passkey (and the 6-digit code when the account asks for it). */
export async function confirmWithPasskey(
	code?: string,
): Promise<{ csrfToken: string }> {
	const optionsJSON = await trpcClient.auth.confirmPasskeyOptions.mutate();
	const response = await startAuthentication({
		optionsJSON: asRequest(optionsJSON),
	});
	return trpcClient.auth.confirmPasskey.mutate({
		challenge: optionsJSON.challenge,
		response: response as never,
		...(code !== undefined && code !== "" && { code }),
	});
}

/**
 * Adds a passkey: the options (a critical call: `getOptions` runs it through `useRetryAfterConfirm` at the call site), the browser's
 * prompt, then `passkeys.register`.
 */
export async function addPasskey(
	name: string,
	getOptions: () => Promise<
		Awaited<ReturnType<typeof trpcClient.passkeys.registerOptions.mutate>>
	> = () => trpcClient.passkeys.registerOptions.mutate(),
): Promise<PasskeyView> {
	const optionsJSON = await getOptions();
	const response = await startRegistration({
		optionsJSON: asCreation(optionsJSON),
	});
	return trpcClient.passkeys.register.mutate({
		name,
		challenge: optionsJSON.challenge,
		response: response as never,
	});
}

/** A closed or timed-out prompt, an authenticator that is added already, or the server's own sentence. */
export function passkeyErrorText(error: unknown): string {
	const name = error instanceof Error ? error.name : undefined;
	if (name === "NotAllowedError" || name === "AbortError")
		return PASSKEY_CANCELLED;
	if (name === "InvalidStateError") return PASSKEY_EXISTS;
	return error instanceof Error ? error.message : "Something went wrong.";
}

// The options come through tRPC's serialised types, which spell the library's buffer types out in full: the JSON is the library's own.
const asRequest = (options: unknown) =>
	options as Parameters<typeof startAuthentication>[0]["optionsJSON"];
const asCreation = (options: unknown) =>
	options as Parameters<typeof startRegistration>[0]["optionsJSON"];

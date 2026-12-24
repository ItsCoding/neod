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
	WebAuthnAbortService,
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

/** Whether the owner is looking at this page: visible and with the focus. */
const inFront = () =>
	document.visibilityState === "visible" && document.hasFocus();

/** Resolves once the page is in front; rejects when `signal` aborts first. */
function pageInFront(signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const stop = () => {
			window.removeEventListener("focus", check);
			document.removeEventListener("visibilitychange", check);
			signal.removeEventListener("abort", give);
		};
		const check = () => {
			if (!inFront()) return;
			stop();
			resolve();
		};
		const give = () => {
			stop();
			reject(signal.reason);
		};
		if (signal.aborted) return reject(signal.reason);
		window.addEventListener("focus", check);
		document.addEventListener("visibilitychange", check);
		signal.addEventListener("abort", give);
		check();
	});
}

/** One try at a passkey sign-in. */
export interface PasskeyTry {
	/** Ends the try: an open prompt is closed, and whatever answers afterwards is not used. */
	signal: AbortSignal;
	/** neod asks without a click: only while the page is in front, otherwise when that first happens. */
	auto: boolean;
	/** The owner answered the prompt; the answer is on its way to the server. */
	onConfirmed?: () => void;
}

/** Sign in: the options, the browser's prompt, then the answer of `auth.loginPasskey` (a session, the code step or an approval wait). */
export async function signInWithPasskey({
	signal = new AbortController().signal,
	auto = false,
	onConfirmed,
}: Partial<PasskeyTry> = {}): Promise<SignInAnswer> {
	// The options are read right before the prompt, never ahead of a wait: their challenge lives 2 minutes, and an answer to an
	// expired one counts as a failed sign-in.
	let optionsJSON: Awaited<
		ReturnType<typeof trpcClient.auth.passkeyOptions.mutate>
	>;
	do {
		if (auto) await pageInFront(signal);
		optionsJSON = await trpcClient.auth.passkeyOptions.mutate();
		signal.throwIfAborted();
	} while (auto && !inFront());
	const close = () => WebAuthnAbortService.cancelCeremony();
	signal.addEventListener("abort", close);
	const response = await startAuthentication({
		optionsJSON: asRequest(optionsJSON),
	}).finally(() => signal.removeEventListener("abort", close));
	// Some password managers answer although the prompt was ended.
	signal.throwIfAborted();
	onConfirmed?.();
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

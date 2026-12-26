import {
	PASSKEY_CANCELLED,
	PASSKEY_CHALLENGE_MS,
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
			code: string;
			expiresAt: number;
			/** The network lets the owner's approved devices approve too. */
			devices: boolean;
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

/**
 * How long after its challenge was asked for an answer is still sent. The server drops the challenge after
 * `PASSKEY_CHALLENGE_MS` and counts an answer to a dropped one as a failed sign-in; five of those block the address, password
 * included.
 */
export const PASSKEY_ANSWER_MS = PASSKEY_CHALLENGE_MS - 20_000;
export const PASSKEY_TOO_LATE =
	"The passkey prompt was open for too long. Try again.";

const closePrompt = () => WebAuthnAbortService.cancelCeremony();

/** The newest prompt: closing is global, so only its own timer may close it. */
let latest = 0;

/** The browser's prompt for a challenge asked for at `askedAt` (the client's clock, which starts before the server's): closed in time. */
function promptInTime(options: unknown, askedAt: number) {
	const mine = ++latest;
	const timer = setTimeout(
		() => {
			// A password manager that ignores the abort never settles: its timer outlives its prompt.
			if (mine === latest) closePrompt();
		},
		PASSKEY_ANSWER_MS - (Date.now() - askedAt),
	);
	return startAuthentication({ optionsJSON: asRequest(options) }).finally(() =>
		clearTimeout(timer),
	);
}

/**
 * Asked again once the owner said yes: the timer stands still while the computer sleeps, and a password manager may answer
 * although its prompt was closed. `Date.now()` also counts the sleep; a clock set back says nothing, so that is late too.
 */
function assertInTime(askedAt: number): void {
	const age = Date.now() - askedAt;
	if (age < 0 || age >= PASSKEY_ANSWER_MS) throw new Error(PASSKEY_TOO_LATE);
}

/** One try at a passkey sign-in. */
export interface PasskeyTry {
	/** Ends the try: an open prompt is closed, and whatever answers afterwards is not used. */
	signal: AbortSignal;
	/** neod asks without a click: only while the page is in front, otherwise when that first happens. */
	auto: boolean;
	/** The owner answered the prompt. */
	onConfirmed?: () => void;
}

/**
 * Sign in: the options, the browser's prompt, then the answer of `auth.loginPasskey` (a session, the code step or an approval
 * wait). An automatic try that finds a session when the page comes to the front (signed in in another tab) answers with it.
 */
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
	let askedAt: number;
	do {
		if (auto) {
			await pageInFront(signal);
			const me = await trpcClient.auth.me.query();
			signal.throwIfAborted();
			if (me) return { kind: "session", csrfToken: me.csrfToken };
		}
		askedAt = Date.now();
		optionsJSON = await trpcClient.auth.passkeyOptions.mutate();
		signal.throwIfAborted();
	} while (auto && !inFront());
	signal.addEventListener("abort", closePrompt);
	const response = await promptInTime(optionsJSON, askedAt).finally(() =>
		signal.removeEventListener("abort", closePrompt),
	);
	// Some password managers answer although the prompt was ended.
	signal.throwIfAborted();
	onConfirmed?.();
	// After `onConfirmed`: an owner who did say yes is told why nothing happened, also after an automatic try.
	assertInTime(askedAt);
	return (await trpcClient.auth.loginPasskey.mutate({
		challenge: optionsJSON.challenge,
		response: response as never,
	})) as SignInAnswer;
}

/** Confirm a critical call with a passkey (and the 6-digit code when the account asks for it). */
export async function confirmWithPasskey(
	code?: string,
): Promise<{ csrfToken: string }> {
	const askedAt = Date.now();
	const optionsJSON = await trpcClient.auth.confirmPasskeyOptions.mutate();
	const response = await promptInTime(optionsJSON, askedAt);
	assertInTime(askedAt);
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
	// this prompt is the newest now: the timer of an unsettled one must not close it (closing is global)
	latest += 1;
	const response = await startRegistration({
		optionsJSON: asCreation(optionsJSON),
	});
	return trpcClient.passkeys.register.mutate({
		name,
		challenge: optionsJSON.challenge,
		response: response as never,
	});
}

/** The owner's passkey for the public sign-in page; it is no passkey of the panel. */
export async function addOutsidePasskey(
	name: string,
	getOptions: () => Promise<
		Awaited<
			ReturnType<typeof trpcClient.signInProvider.ownerPasskeyOptions.mutate>
		>
	>,
): Promise<void> {
	const optionsJSON = await getOptions();
	// as above: this prompt is the newest now
	latest += 1;
	const response = await startRegistration({
		optionsJSON: asCreation(optionsJSON),
	});
	await trpcClient.signInProvider.ownerPasskeyAdd.mutate({
		name,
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

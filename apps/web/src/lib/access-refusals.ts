import type { AppRouter } from "@neo/server";
import { type AppId, parseRefusal, type Reason } from "@neo/shared";
import { TRPCClientError, type TRPCLink } from "@trpc/client";
import { observable } from "@trpc/server/observable";
import { neoCode } from "@/lib/errors";

/** A change the server refused because of the network policy ("Docker is view only from Tailscale. Changes need your LAN."). */
export type AccessRefusal = {
	app: AppId;
	reason: Reason;
	message: string;
};

/** What a failed call says about the policy, or undefined when it is some other failure. */
export function refusalOf(error: unknown): AccessRefusal | undefined {
	if (!(error instanceof TRPCClientError) || neoCode(error) !== "FORBIDDEN")
		return undefined;
	const read = parseRefusal(error.message);
	return read
		? { app: read.app, reason: read.reason, message: error.message }
		: undefined;
}

type Listener = (refusal: AccessRefusal) => void;
const listeners = new Set<Listener>();

/** `listener` hears every refused change from now until the returned function is called. */
export function onAccessRefusal(listener: Listener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

function announce(refusal: AccessRefusal) {
	for (const listener of [...listeners]) listener(refusal);
}

/**
 * Call options that keep the link quiet about this one call (`trpcClient.x.mutate(input, QUIET)`): its caller handles a
 * refusal itself (shows the sentence in its own place). Per call, so another call's refusal still shows.
 */
export const QUIET = { context: { quiet: true } } as const;

/**
 * A tRPC link that tells the listeners when a mutation is refused by the network policy. Queries are not announced (a hidden
 * app's page says so itself and a page makes many of them); the failure itself goes on to the caller unchanged.
 */
export const refusalLink: TRPCLink<AppRouter> = () => {
	return ({ op, next }) =>
		observable((observer) => {
			const subscription = next(op).subscribe({
				next: (value) => observer.next(value),
				error: (error) => {
					if (op.type === "mutation" && op.context.quiet !== true) {
						const refusal = refusalOf(error);
						if (refusal) announce(refusal);
					}
					observer.error(error);
				},
				complete: () => observer.complete(),
			});
			return () => subscription.unsubscribe();
		});
};

/** Whether the words are already on the page (a banner or a line of the call site's own), outside the toasts. */
export function shownInline(message: string): boolean {
	for (const el of document.body.querySelectorAll("*")) {
		if (el.closest(".toast")) continue;
		if (!el.textContent?.includes(message)) continue;
		// The innermost element that holds the whole sentence (a paragraph with a link inside counts), not hidden.
		if ([...el.children].some((child) => child.textContent?.includes(message)))
			continue;
		if (el.checkVisibility?.() === false) continue;
		return true;
	}
	return false;
}

const API_PATH = /^\/(api|upload|download)\//;

/**
 * Watches the plain HTTP calls (`fetch` and XMLHttpRequest, which the file and attachment routes use) for a change the policy
 * refused (403 with the server's sentence in `{ error }`) and announces it like the link does: the owner gets
 * the sentence. Observing only: the call fails for its caller as before, and nothing is sent again (a body may be a stream).
 * Returns the function that takes the watch down.
 */
export function watchApiRefusals(): () => void {
	const examine = (method: string, url: string, body: unknown) => {
		if (method === "GET" || method === "HEAD") return;
		let path: string;
		try {
			const parsed = new URL(url, location.origin);
			if (parsed.origin !== location.origin) return;
			path = parsed.pathname;
		} catch {
			return;
		}
		if (!API_PATH.test(path)) return;
		const text =
			typeof body === "object" && body !== null
				? (body as { error?: unknown }).error
				: undefined;
		const read = typeof text === "string" ? parseRefusal(text) : undefined;
		if (read && typeof text === "string")
			announce({ app: read.app, reason: read.reason, message: text });
	};

	const originalFetch = window.fetch;
	window.fetch = async (input, init) => {
		const response = await originalFetch.call(window, input, init);
		if (response.status === 403) {
			const method = (
				init?.method ?? (input instanceof Request ? input.method : "GET")
			).toUpperCase();
			const url =
				typeof input === "string"
					? input
					: input instanceof URL
						? input.href
						: input.url;
			response
				.clone()
				.json()
				.then(
					(body) => examine(method, url, body),
					() => undefined,
				);
		}
		return response;
	};

	type Tracked = XMLHttpRequest & { neoCall?: { method: string; url: string } };
	const proto = XMLHttpRequest.prototype;
	const originalOpen = proto.open;
	const originalSend = proto.send;
	proto.open = function (this: Tracked, method: string, url: string | URL) {
		this.neoCall = { method: method.toUpperCase(), url: String(url) };
		// biome-ignore lint/suspicious/noExplicitAny: `open` has two overloads; the arguments go on as they came
		return (originalOpen as any).apply(this, arguments);
	} as typeof proto.open;
	proto.send = function (this: Tracked) {
		const call = this.neoCall;
		if (call)
			this.addEventListener("loadend", () => {
				if (this.status !== 403) return;
				try {
					examine(call.method, call.url, JSON.parse(this.responseText));
				} catch {
					// not JSON: not ours
				}
			});
		// biome-ignore lint/suspicious/noExplicitAny: `send` takes the body as it came
		return (originalSend as any).apply(this, arguments);
	} as typeof proto.send;

	return () => {
		window.fetch = originalFetch;
		proto.open = originalOpen;
		proto.send = originalSend;
	};
}

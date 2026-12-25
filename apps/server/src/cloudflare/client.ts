import { NeoError } from "@neo/shared";

// The Cloudflare API calls neo makes (tunnel, DNS, Access), over `fetch`: the account-wide management token travels in
// the `Authorization` header only, and nothing here logs a header or a body. The token is read from the vault on every
// call (`token()`), so a rotation takes effect at once and no copy of it lives in a long-lived object.
// (the same minimal envelope handling; the SDK itself is not used: a `fetch` wrapper is smaller than the pinned SDK).

export const CLOUDFLARE_API = "https://api.cloudflare.com/client/v4";

/** A Cloudflare answer that is not success. `message` is Cloudflare's own sentence, cut and cleaned, never the token. */
export class CloudflareError extends Error {
	constructor(
		readonly status: number,
		message: string,
		/** A try before this one got no answer or a server error: the work may have been done all the same. */
		readonly maybeDone = false,
	) {
		super(message);
		this.name = "CloudflareError";
	}
}

export interface CloudflareClientOptions {
	token: () => string;
	/** `NEO_CLOUDFLARE_API` (contains `/client/v4`). */
	base: string;
	fetch?: typeof fetch;
	/** Per-call timeout. Default 15 s. */
	timeoutMs?: number;
	/** Waits between retries (tests make it instant). */
	sleep?: (ms: number) => Promise<void>;
	/** One line per call: method, path without query, status. No header, body or token ever. */
	log?: (line: string) => void;
}

export interface CallOptions {
	query?: Record<string, string>;
	body?: unknown;
}

export interface CloudflareClient {
	call<T>(
		method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
		path: string,
		opts?: CallOptions,
	): Promise<T>;
}

const RETRIES = 3;
const BACKOFF_MS = [250, 1000, 2000];
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

/** An identifier that goes into a path: hex ids and uuids only, so no `/`, `..` or `?` can ride along. */
export function pathId(id: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/.test(id))
		throw new NeoError("INVALID", "not a valid Cloudflare id");
	return id;
}

export function createCloudflareClient(
	opts: CloudflareClientOptions,
): CloudflareClient {
	const doFetch = opts.fetch ?? fetch;
	const sleep =
		opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

	return {
		async call<T>(
			method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
			path: string,
			call: CallOptions = {},
		): Promise<T> {
			const token = opts.token();
			const url = new URL(`${opts.base}${path}`);
			for (const [key, value] of Object.entries(call.query ?? {}))
				url.searchParams.set(key, value);
			// A retry of a POST could create a second object after a lost answer: only 429 (not processed) retries a POST.
			const idempotent = method !== "POST";
			let last: CloudflareError | null = null;
			let maybeDone = false;
			for (let attempt = 0; attempt <= RETRIES; attempt++) {
				if (attempt > 0) await sleep(BACKOFF_MS[attempt - 1] ?? 2000);
				let response: Response;
				try {
					response = await doFetch(url, {
						method,
						headers: {
							authorization: `Bearer ${token}`,
							accept: "application/json",
							...(call.body === undefined
								? {}
								: { "content-type": "application/json" }),
						},
						body:
							call.body === undefined ? undefined : JSON.stringify(call.body),
						signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
						// An API answer never redirects; following one could send the token elsewhere.
						redirect: "error",
					});
				} catch (error) {
					const timeout =
						error instanceof Error &&
						(error.name === "TimeoutError" || error.name === "AbortError");
					last = new CloudflareError(
						0,
						timeout
							? "Cloudflare did not answer in time"
							: "Could not reach Cloudflare",
						maybeDone,
					);
					maybeDone = true;
					opts.log?.(
						`${method} ${url.pathname} ${timeout ? "timeout" : "failed"}`,
					);
					if (idempotent && attempt < RETRIES) continue;
					throw last;
				}
				opts.log?.(`${method} ${url.pathname} ${response.status}`);
				let json: unknown = null;
				try {
					json = await response.json();
				} catch {
					// not JSON: leave null
				}
				const envelope = (json ?? {}) as {
					success?: boolean;
					result?: unknown;
					errors?: Array<{ message?: unknown }>;
				};
				if (response.ok && envelope.success !== false)
					return (envelope.result ?? null) as T;
				const first = envelope.errors?.[0]?.message;
				const message = (
					typeof first === "string" && first !== ""
						? first
						: `Cloudflare answered ${response.status}`
				)
					.split(token)
					.join("***")
					.replace(CONTROL, " ")
					.slice(0, 200);
				last = new CloudflareError(response.status, message, maybeDone);
				if (response.status >= 500) maybeDone = true;
				const retry =
					response.status === 429 || (response.status >= 500 && idempotent);
				if (retry && attempt < RETRIES) continue;
				throw last;
			}
			throw last ?? new CloudflareError(0, "Could not reach Cloudflare");
		},
	};
}

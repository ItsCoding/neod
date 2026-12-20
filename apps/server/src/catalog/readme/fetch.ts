// One guarded GET for the README and its images. What comes back is third-party data: it is read into memory with a size
// limit, judged by its type, and never run. The rules, in the order they are applied to every hop (the first address and
// every redirect):
//   - https only, no user name or password in the address, no other port than 443, no address literal;
//   - the host must be on the allow-list the caller gives (a short list of hosts, see `sources.ts`);
//   - the connection goes through `safeLookup`: the address a name resolves to is judged when the connection is made, so a
//     private, loopback, link-local or reserved address is refused even when the name is on the list (DNS rebinding);
//   - at most `MAX_REDIRECTS` redirects, each judged again;
//   - a size limit while reading, a deadline for the whole request, and a content type check.

import type { IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { type SafeLookup, safeLookup } from "../../iso/ssrf.js";

export const MAX_README_BYTES = 512 * 1024;
export const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
export const MAX_REDIRECTS = 3;
const TIMEOUT_MS = 8_000;

/** Why nothing came back: the caller tells "not there" (404) from "could not ask" (offline, refused, too large). */
export class FetchFailed extends Error {
	constructor(
		readonly kind:
			| "not-found"
			| "refused"
			| "too-large"
			| "bad-type"
			| "failed",
		message: string,
	) {
		super(message);
	}
}

export interface Answer {
	status: number;
	headers: IncomingHttpHeaders;
	body: AsyncIterable<Buffer | Uint8Array>;
	destroy(): void;
}

/** One request, no redirect followed. A seam for tests; the default is `https.request` with the address filter. */
export type Transport = (
	url: URL,
	o: {
		lookup: SafeLookup;
		signal: AbortSignal;
		headers: Record<string, string>;
	},
) => Promise<Answer>;

export const httpsTransport: Transport = (url, o) =>
	new Promise((resolve, reject) => {
		const req = httpsRequest(
			url,
			{
				method: "GET",
				headers: o.headers,
				lookup: o.lookup as never,
				signal: o.signal,
			},
			(res) =>
				resolve({
					status: res.statusCode ?? 0,
					headers: res.headers,
					body: res,
					destroy: () => res.destroy(),
				}),
		);
		req.on("error", reject);
		req.end();
	});

export interface GetPolicy {
	/** Whether a host (lower case, no port) may be asked. */
	allowHost: (host: string) => boolean;
	maxBytes: number;
	/** Reads on up to `maxBytes` and says so, instead of refusing a longer body (the README). */
	truncate?: boolean;
	/** Accepts the content type (`image/png`, without parameters, lower case). */
	allowType: (type: string) => boolean;
	accept: string;
}

export interface GetDeps {
	transport?: Transport;
	lookup?: SafeLookup;
	timeoutMs?: number;
}

export interface Fetched {
	bytes: Buffer;
	/** The type the server claimed (without parameters). */
	type: string;
	/** The address that answered, after the redirects. */
	url: URL;
	truncated: boolean;
}

/** Judges one address before anything is sent to it. Throws `FetchFailed("refused")`. */
export function assertAllowed(url: URL, allowHost: (host: string) => boolean) {
	if (url.protocol !== "https:")
		throw new FetchFailed("refused", "Only https addresses are fetched");
	if (url.username || url.password)
		throw new FetchFailed("refused", "An address with a password is refused");
	if (url.port !== "" && url.port !== "443")
		throw new FetchFailed("refused", "Only the https port is used");
	const host = url.hostname.toLowerCase();
	// `[::1]` and `127.0.0.1` never name an allowed host, but they are refused for what they are, before the list is asked
	if (isIP(host.replace(/^\[|\]$/g, "")) !== 0)
		throw new FetchFailed("refused", "An address literal is refused");
	if (!allowHost(host))
		throw new FetchFailed("refused", `${host} is not a host neod fetches from`);
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export async function guardedGet(
	start: URL,
	policy: GetPolicy,
	deps: GetDeps = {},
): Promise<Fetched> {
	const transport = deps.transport ?? httpsTransport;
	const lookup = deps.lookup ?? safeLookup(false);
	const signal = AbortSignal.timeout(deps.timeoutMs ?? TIMEOUT_MS);
	let url = start;
	try {
		for (let hop = 0; ; hop += 1) {
			assertAllowed(url, policy.allowHost);
			const answer = await transport(url, {
				lookup,
				signal,
				headers: {
					accept: policy.accept,
					"accept-encoding": "identity",
					"user-agent": "neod",
				},
			});
			const location = answer.headers.location;
			if (REDIRECTS.has(answer.status) && typeof location === "string") {
				answer.destroy();
				if (hop >= MAX_REDIRECTS)
					throw new FetchFailed("refused", "Too many redirects");
				try {
					url = new URL(location, url);
				} catch {
					throw new FetchFailed("refused", "A redirect to nowhere");
				}
				continue;
			}
			if (answer.status === 404 || answer.status === 410) {
				answer.destroy();
				throw new FetchFailed("not-found", "Not found");
			}
			if (answer.status !== 200) {
				answer.destroy();
				throw new FetchFailed("failed", `The answer was ${answer.status}`);
			}
			const type = String(answer.headers["content-type"] ?? "")
				.split(";")[0]
				?.trim()
				.toLowerCase();
			if (!type || !policy.allowType(type)) {
				answer.destroy();
				throw new FetchFailed("bad-type", `Not a type neod takes: ${type}`);
			}
			const declared = Number(answer.headers["content-length"]);
			if (
				!policy.truncate &&
				Number.isFinite(declared) &&
				declared > policy.maxBytes
			) {
				answer.destroy();
				throw new FetchFailed("too-large", "The file is too large");
			}
			const chunks: Buffer[] = [];
			let size = 0;
			let truncated = false;
			for await (const chunk of answer.body) {
				const part = Buffer.from(chunk);
				if (size + part.length > policy.maxBytes) {
					answer.destroy();
					if (!policy.truncate)
						throw new FetchFailed("too-large", "The file is too large");
					chunks.push(part.subarray(0, policy.maxBytes - size));
					size = policy.maxBytes;
					truncated = true;
					break;
				}
				chunks.push(part);
				size += part.length;
			}
			return { bytes: Buffer.concat(chunks), type, url, truncated };
		}
	} catch (error) {
		if (error instanceof FetchFailed) throw error;
		throw new FetchFailed(
			"failed",
			error instanceof Error ? error.message : "The request failed",
		);
	}
}

/** The kinds of image neo keeps, by what the bytes themselves say (not by the header). SVG is never one of them. */
export function sniffImage(
	bytes: Buffer,
): { type: string; ext: "png" | "jpg" | "gif" | "webp" } | null {
	if (
		bytes.length >= 8 &&
		bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
	)
		return { type: "image/png", ext: "png" };
	if (
		bytes.length >= 3 &&
		bytes[0] === 0xff &&
		bytes[1] === 0xd8 &&
		bytes[2] === 0xff
	)
		return { type: "image/jpeg", ext: "jpg" };
	if (
		bytes.length >= 6 &&
		/^GIF8[79]a$/.test(bytes.subarray(0, 6).toString("latin1"))
	)
		return { type: "image/gif", ext: "gif" };
	if (
		bytes.length >= 12 &&
		bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
		bytes.subarray(8, 12).toString("latin1") === "WEBP"
	)
		return { type: "image/webp", ext: "webp" };
	return null;
}

/** The types an image may be served with by its host; `image/svg+xml` is not among them. */
export const IMAGE_TYPES = new Set([
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
]);
/** What raw.githubusercontent.com says of a text file. */
export const TEXT_TYPES = new Set([
	"text/plain",
	"text/markdown",
	"text/x-markdown",
]);

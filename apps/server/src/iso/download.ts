import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { rm } from "node:fs/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { NeoError } from "@neo/shared";
import { isSafeAddress, type SafeLookup, safeLookup } from "./ssrf.js";

/** A failure with a message the owner can read as it is. */
export class DownloadError extends Error {}
/** The file arrived whole and is another one than was expected. */
export class ChecksumError extends DownloadError {}

/** The checksum a file must have, in lower or upper case hex. */
export interface Checksum {
	algo: "sha256" | "sha512";
	hex: string;
}

const MAX_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 15_000;
const IDLE_TIMEOUT_MS = 60_000;
const TOO_BIG = "The download is larger than the free space allows";

export interface FetchOptions {
	/** The owner ticked "Allow a LAN address". */
	allowLan: boolean;
	/** The most bytes that may arrive: the library limit and the room the disk guard sees. */
	maxBytes: number;
	signal: AbortSignal;
	onProgress(sent: number, total: number | null): void;
	/** The checksum the file must have; compared before the file is anybody's. */
	expected?: Checksum;
	/** The only hosts that may be asked, also after a redirect (a file nothing else vouches for). */
	hosts?: readonly string[];
	// Seams for the tests:
	/**
	 * The judgement of one address; default `isSafeAddress(ip, allowLan)`. Used for literals and at connect time.
	 * `allowLan` is true only on the hops to the host the owner typed, never on a redirect to another host.
	 */
	isSafe?: (ip: string, allowLan: boolean) => boolean;
	/** The `lookup` of the connection; default `safeLookup`, which asks `isSafe`. */
	lookup?: SafeLookup;
	/** Certificate authority for https (a self-signed test server). */
	tlsCa?: string | Buffer;
	connectTimeoutMs?: number;
	idleTimeoutMs?: number;
}

/** Rules for one hop (the first address and each redirect): the scheme, no credentials, no https to http. */
export function checkRedirect(from: URL | null, to: URL): void {
	if (to.protocol !== "http:" && to.protocol !== "https:")
		throw new DownloadError("Only http and https addresses can be downloaded");
	if (to.username !== "" || to.password !== "")
		throw new DownloadError(
			"The address must not contain a user name or password",
		);
	if (from?.protocol === "https:" && to.protocol === "http:")
		throw new DownloadError(
			"The server redirects from https to http, which is not allowed",
		);
}

/** The host name of a URL without the brackets of an IPv6 literal. */
const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, "");

/**
 * One request. The address is judged when the socket is made (`lookup`), for a literal address before it, and once
 * more on the connected socket. Resolves with the response (not read yet).
 */
function get(
	url: URL,
	opts: FetchOptions,
	isSafe: (ip: string) => boolean,
	lookup: SafeLookup,
): Promise<IncomingMessage> {
	return new Promise((resolve, reject) => {
		const host = hostOf(url);
		if (isIP(host) !== 0 && !isSafe(host))
			return reject(
				new DownloadError(`The address ${host} is not allowed for a download`),
			);
		const secure = url.protocol === "https:";
		const req = (secure ? httpsRequest : httpRequest)(
			{
				protocol: url.protocol,
				hostname: host,
				port: url.port || undefined,
				path: `${url.pathname}${url.search}`,
				method: "GET",
				headers: {
					host: url.host,
					accept: "*/*",
					"accept-encoding": "identity",
					"user-agent": "neod",
				},
				// No pooled connection: every hop connects, and is judged, again.
				agent: false,
				lookup: lookup as never,
				signal: opts.signal,
				...(secure && opts.tlsCa ? { ca: opts.tlsCa } : {}),
			},
			(response) => {
				// The request's timer covers the time until the headers are in. From here the body timer of `fetchToFile` watches,
				// with the same duration: two timers on one stall race, and when the request's one won, the socket was closed under
				// the response and the owner read "The connection was reset".
				req.setTimeout(0);
				resolve(response);
			},
		);
		const connectTimer = setTimeout(
			() =>
				req.destroy(new DownloadError(`Could not connect to ${host} in time`)),
			opts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
		);
		req.once("socket", (socket) => {
			socket.once(secure ? "secureConnect" : "connect", () => {
				clearTimeout(connectTimer);
				const remote = socket.remoteAddress;
				if (remote && !isSafe(remote))
					req.destroy(
						new DownloadError(
							`The address of ${host} is not allowed for a download`,
						),
					);
			});
		});
		req.setTimeout(opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS, () =>
			req.destroy(new DownloadError("The server stopped sending data")),
		);
		req.once("error", (error) => {
			clearTimeout(connectTimer);
			reject(error);
		});
		req.once("close", () => clearTimeout(connectTimer));
		req.end();
	});
}

/**
 * Downloads `url` into `file` (created exclusively, mode 0600; removed again on any failure). Redirects are followed
 * by hand, at most 5, each one re-validated; the size is bounded by `Content-Length` and by the running count; the
 * checksums are computed while streaming. `lastModified` is what the server says about the file (UTC epoch ms).
 */
export async function fetchToFile(
	url: URL,
	file: string,
	opts: FetchOptions,
): Promise<{ bytes: number; sha256: string; lastModified: number | null }> {
	// "Allow a LAN address" is for the address the owner typed: a public server must not be able to send us to the LAN.
	const rulesFor = (hop: URL) => {
		const lan = opts.allowLan && hostOf(hop) === hostOf(url);
		const isSafe = (ip: string) =>
			opts.isSafe ? opts.isSafe(ip, lan) : isSafeAddress(ip, lan);
		return { isSafe, lookup: opts.lookup ?? safeLookup(lan, { isSafe }) };
	};
	let wrote = false;
	try {
		let current = url;
		checkRedirect(null, current);
		let response: IncomingMessage;
		for (let hop = 0; ; hop++) {
			if (opts.hosts && !opts.hosts.includes(hostOf(current)))
				throw new DownloadError(
					`The server redirects to ${hostOf(current)}, which is not allowed for this file`,
				);
			const { isSafe, lookup } = rulesFor(current);
			response = await get(current, opts, isSafe, lookup);
			const status = response.statusCode ?? 0;
			const location = response.headers.location;
			if ([301, 302, 303, 307, 308].includes(status) && location) {
				response.destroy();
				if (hop >= MAX_REDIRECTS) throw new DownloadError("Too many redirects");
				let next: URL;
				try {
					next = new URL(location, current);
				} catch {
					throw new DownloadError("The server sent an invalid redirect");
				}
				checkRedirect(current, next);
				current = next;
				continue;
			}
			break;
		}
		if (response.statusCode !== 200) {
			response.destroy();
			throw new DownloadError(`The server answered ${response.statusCode}`);
		}
		const lengthHeader = response.headers["content-length"];
		const total =
			typeof lengthHeader === "string" && /^\d{1,16}$/.test(lengthHeader)
				? Number(lengthHeader)
				: null;
		if (total !== null && total > opts.maxBytes) {
			response.destroy();
			throw new DownloadError(TOO_BIG);
		}
		const hash = createHash("sha256");
		const { expected } = opts;
		// the library keeps the SHA-256; a maker may give another one
		const second =
			expected && expected.algo !== "sha256"
				? createHash(expected.algo)
				: undefined;
		let bytes = 0;
		const counter = new Transform({
			transform(chunk: Buffer, _encoding, done) {
				bytes += chunk.length;
				if (bytes > opts.maxBytes) return done(new DownloadError(TOO_BIG));
				hash.update(chunk);
				second?.update(chunk);
				opts.onProgress(bytes, total);
				done(null, chunk);
			},
		});
		// The server may stop talking in the middle of the body: destroying the response with our own error makes the
		// pipeline fail with it.
		const stalled = () =>
			response.destroy(new DownloadError("The server stopped sending data"));
		let idle = setTimeout(stalled, opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
		response.on("data", () => {
			clearTimeout(idle);
			idle = setTimeout(stalled, opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS);
		});
		// The file is ours to remove only once it has been created (the name is never reused, but be sure).
		const out = createWriteStream(file, { flags: "wx", mode: 0o600 });
		out.once("open", () => {
			wrote = true;
		});
		try {
			await pipeline(response, counter, out, { signal: opts.signal });
		} finally {
			clearTimeout(idle);
		}
		if (bytes === 0) throw new DownloadError("The downloaded file is empty");
		if (total !== null && bytes !== total)
			throw new DownloadError("The download ended early");
		const sha256 = hash.digest("hex");
		if (expected) {
			const wanted = expected.hex.toLowerCase();
			const got = second ? second.digest("hex") : sha256;
			if (wanted !== got)
				throw new ChecksumError(
					`Checksum mismatch: expected ${wanted}, got ${got}`,
				);
		}
		const modified = Date.parse(response.headers["last-modified"] ?? "");
		return {
			bytes,
			sha256,
			lastModified: Number.isNaN(modified) ? null : modified,
		};
	} catch (error) {
		if (wrote) await rm(file, { force: true });
		throw error instanceof DownloadError || !(error instanceof Error)
			? error
			: new DownloadError(describe(error));
	}
}

/** A network error as one sentence. */
function describe(error: Error): string {
	const code = (error as NodeJS.ErrnoException).code;
	if (/not allowed for a download/.test(error.message)) return error.message;
	if (error.name === "AbortError") return "The download was cancelled";
	if (code === "ENOTFOUND" || code === "EAI_AGAIN")
		return "The host name could not be resolved";
	if (code === "ECONNREFUSED") return "The server refused the connection";
	if (code === "ECONNRESET") return "The connection was reset";
	if (code === "ETIMEDOUT") return "The connection timed out";
	if (code?.startsWith("ERR_TLS") || code === "DEPTH_ZERO_SELF_SIGNED_CERT")
		return "The server's certificate is not valid";
	return error.message || "The download failed";
}

/**
 * The check the router makes when the owner asks for a download, so a refused address is refused at once with its
 * reason. It is a courtesy: the job judges the address again when it connects, and that is the one that counts.
 */
export async function vetDownloadUrl(
	text: string,
	allowLan: boolean,
	deps: { isSafe?: (ip: string) => boolean; lookup?: SafeLookup } = {},
): Promise<void> {
	let url: URL;
	try {
		url = new URL(text);
	} catch {
		throw new NeoError("INVALID", "That is not a web address");
	}
	try {
		checkRedirect(null, url);
	} catch (error) {
		throw new NeoError("INVALID", (error as Error).message);
	}
	const host = hostOf(url);
	const isSafe = deps.isSafe ?? ((ip: string) => isSafeAddress(ip, allowLan));
	if (isIP(host) !== 0) {
		if (!isSafe(host))
			throw new NeoError(
				"INVALID",
				`The address ${host} is not allowed for a download`,
			);
		return;
	}
	const lookup = deps.lookup ?? safeLookup(allowLan, { isSafe });
	await new Promise<void>((resolve, reject) =>
		lookup(host, { all: true }, (error) => (error ? reject(error) : resolve())),
	).catch((error: Error) => {
		throw new NeoError("INVALID", describe(error));
	});
}

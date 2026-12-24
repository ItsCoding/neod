import { request as httpsRequest } from "node:https";
import { connect as tlsConnect } from "node:tls";

// One request to an app the way a visitor's goes: through the gateway, at this server's own address, under the app's name.
// For the Assistant with the owner's leave; who may ask and what is sent is decided before. Nothing is followed.
//
// It carries the grant and the app's cookies, so it goes to this server's gateway or nowhere: the connection is made from
// the address it goes to (an address that is not this server's cannot be bound), and the certificate is checked for the
// app's name before anything is sent.

export const APP_REQUEST_TIMEOUT_MS = 30_000;

export interface AppRequest {
	method: string;
	/** Path and query, starting with `/`. */
	path: string;
	headers: Record<string, string>;
	body?: string;
}

export interface AppReply {
	status: number;
	contentType: string | null;
	location: string | null;
	setCookie: string[];
	/** At most the limit asked for. */
	body: Buffer;
	truncated: boolean;
}

/** Null: no whole answer came in time. */
export function appRequest(
	address: string,
	host: string,
	request: AppRequest,
	options: {
		limit: number;
		timeoutMs?: number;
		port?: number;
		send?: typeof httpsRequest;
		/** The authorities a test trusts in place of the usual ones. */
		ca?: string;
	},
): Promise<AppReply | null> {
	return new Promise((resolve) => {
		let done = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (reply: AppReply | null) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			resolve(reply);
		};
		try {
			const body =
				request.body === undefined ? null : Buffer.from(request.body, "utf8");
			const sent = (options.send ?? httpsRequest)(
				{
					host: address,
					localAddress: address,
					port: options.port ?? 443,
					servername: host,
					method: request.method,
					path: request.path,
					headers: {
						...request.headers,
						host,
						...(body ? { "content-length": String(body.length) } : {}),
					},
					...(options.ca === undefined ? {} : { ca: options.ca }),
					agent: false,
				},
				(response) => {
					const parts: Buffer[] = [];
					let size = 0;
					const answer = (truncated: boolean) => {
						finish({
							status: response.statusCode ?? 0,
							contentType: response.headers["content-type"] ?? null,
							location: response.headers.location ?? null,
							setCookie: response.headers["set-cookie"] ?? [],
							body: Buffer.concat(parts).subarray(0, options.limit),
							truncated,
						});
						sent.destroy();
					};
					response.on("data", (part: Buffer) => {
						parts.push(part);
						size += part.length;
						if (size > options.limit) answer(true);
					});
					response.on("end", () => answer(false));
					response.on("error", () => finish(null));
				},
			);
			sent.on("error", () => finish(null));
			// the whole of it, not only silence: an answer that trickles ends too
			timer = setTimeout(() => {
				finish(null);
				sent.destroy();
			}, options.timeoutMs ?? APP_REQUEST_TIMEOUT_MS);
			sent.end(body ?? undefined);
		} catch {
			finish(null);
		}
	});
}

/** What this server's gateway at `address` shows for `host`; nothing is sent. */
export type OwnCheck = "ok" | "certificate" | "unreachable";

export function ownCheck(
	address: string,
	host: string,
	options: { port?: number; ca?: string; timeoutMs?: number } = {},
): Promise<OwnCheck> {
	return new Promise((resolve) => {
		const done = (result: OwnCheck) => {
			socket.destroy();
			resolve(result);
		};
		// `localAddress` is taken by the socket underneath and missing from the types of `tls.connect`
		const to = {
			host: address,
			localAddress: address,
			port: options.port ?? 443,
			servername: host,
			...(options.ca === undefined ? {} : { ca: options.ca }),
		};
		const socket = tlsConnect(to);
		socket.setTimeout(options.timeoutMs ?? 5_000, () => done("unreachable"));
		socket.once("secureConnect", () => done("ok"));
		socket.once("error", (error) => {
			// the network's errors are system errors (`E...`), everything else is what the certificate did not satisfy
			const code = (error as NodeJS.ErrnoException).code ?? "";
			done(/^E(?!RR_TLS)[A-Z]+$/.test(code) ? "unreachable" : "certificate");
		});
	});
}

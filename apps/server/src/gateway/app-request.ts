import { request as httpsRequest } from "node:https";

// One request to an app the way a visitor's goes: through the gateway, at this server's own address, under the app's name.
// For the Assistant with the owner's leave; who may ask and what is sent is decided before. Nothing is followed.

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
					port: options.port ?? 443,
					servername: host,
					method: request.method,
					path: request.path,
					headers: {
						...request.headers,
						host,
						...(body ? { "content-length": String(body.length) } : {}),
					},
					// the certificate is judged by the route's check; this is this server's own gateway
					rejectUnauthorized: false,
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

import { request } from "node:http";
import { NeoError, plainLine } from "@neo/shared";
import { execFileResult } from "../exec.js";
import type { CaddyAdmin, RealCaddyOptions } from "../ports.js";

const DEFAULT_SOCKET = "/run/neo-caddy/admin.sock";
const DEFAULT_BIN = "/opt/neo/caddy/caddy";
const DEFAULT_TIMEOUT_MS = 30_000;
/** A configuration is a few kilobytes; an answer over this is not read. */
const MAX_ANSWER = 8 * 1024 * 1024;

const DOWN = "Caddy is not running (sudo systemctl status neo-caddy)";

/** A line of Caddy's complaint: no control characters, cut short. Caddy never echoes a token (it only sees a placeholder). */
const oneLine = plainLine;

interface Answer {
	status: number;
	body: string;
}

/**
 * The admin API of Caddy on its unix socket. There is no TCP admin listener anywhere (S3): the socket is
 * `/run/neo-caddy/admin.sock`, mode 0660, group `neo-caddy`, and neo is the only member. A refused or missing socket is
 * UNAVAILABLE, never a crash.
 */
export function createRealCaddy(opts: RealCaddyOptions = {}): CaddyAdmin {
	const socketPath = opts.socket ?? DEFAULT_SOCKET;
	const bin = opts.bin ?? DEFAULT_BIN;
	const exec = opts.exec ?? execFileResult;
	const timeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	let version: string | undefined;

	const call = (
		method: "GET" | "POST",
		path: string,
		body?: string,
		headers: Record<string, string> = {},
	): Promise<Answer> =>
		new Promise((resolve, reject) => {
			const req = request(
				{
					socketPath,
					method,
					path,
					timeout,
					headers: {
						...(body === undefined
							? {}
							: {
									"content-type": "application/json",
									"content-length": String(Buffer.byteLength(body)),
								}),
						...headers,
					},
				},
				(res) => {
					res.setEncoding("utf8");
					let text = "";
					res.on("data", (chunk: string) => {
						text += chunk;
						if (text.length > MAX_ANSWER) {
							req.destroy();
							reject(
								new NeoError("UNAVAILABLE", "Caddy's answer was too large"),
							);
						}
					});
					res.on("end", () =>
						resolve({ status: res.statusCode ?? 0, body: text }),
					);
				},
			);
			req.on("timeout", () => {
				req.destroy();
				reject(new NeoError("UNAVAILABLE", "Caddy did not answer in time"));
			});
			req.on("error", (error) => {
				const code = (error as NodeJS.ErrnoException).code;
				reject(
					new NeoError(
						"UNAVAILABLE",
						code === "ECONNREFUSED" || code === "ENOENT" || code === "EACCES"
							? DOWN
							: `Caddy could not be reached: ${oneLine(error.message)}`,
					),
				);
			});
			req.end(body);
		});

	return {
		async ping() {
			const answer = await call("GET", "/config/");
			if (answer.status !== 200)
				throw new NeoError("UNAVAILABLE", `Caddy answered ${answer.status}`);
			if (version === undefined) {
				try {
					const result = await exec(bin, ["version"], { timeoutMs: 5_000 });
					version =
						result.code === 0
							? (result.stdout.trim().split(/\s+/)[0] ?? "unknown")
							: "unknown";
				} catch {
					version = "unknown";
				}
				// The first word of `caddy version` is the version, for example v2.11.8.
				if (!/^v?\d[\w.+-]{0,40}$/.test(version)) version = "unknown";
			}
			return { version };
		},

		async load(config, loadOpts) {
			const answer = await call(
				"POST",
				"/load",
				JSON.stringify(config),
				loadOpts?.force ? { "cache-control": "must-revalidate" } : {},
			);
			if (answer.status < 200 || answer.status > 299)
				throw new NeoError(
					"INTERNAL",
					`Caddy refused the configuration (${answer.status}): ${oneLine(answer.body)}`,
				);
		},

		async config() {
			const answer = await call("GET", "/config/");
			if (answer.status !== 200)
				throw new NeoError("UNAVAILABLE", `Caddy answered ${answer.status}`);
			try {
				const parsed: unknown = JSON.parse(answer.body);
				if (typeof parsed === "object" && parsed !== null) return parsed;
			} catch {
				// falls through
			}
			throw new NeoError("UNAVAILABLE", "Caddy's configuration was not JSON");
		},

		async upstreams() {
			const answer = await call("GET", "/reverse_proxy/upstreams");
			if (answer.status !== 200)
				throw new NeoError("UNAVAILABLE", `Caddy answered ${answer.status}`);
			let parsed: unknown;
			try {
				parsed = JSON.parse(answer.body);
			} catch {
				parsed = undefined;
			}
			if (!Array.isArray(parsed))
				throw new NeoError("UNAVAILABLE", "Caddy's upstreams were not a list");
			return parsed.flatMap((u: unknown) => {
				const { address, num_requests } = (u ?? {}) as Record<string, unknown>;
				return typeof address === "string" && typeof num_requests === "number"
					? [{ address, requests: num_requests }]
					: [];
			});
		},
	};
}

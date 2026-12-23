import type { DockerDriver } from "@neo/host";
import { NeoError, StackName } from "@neo/shared";
import type { FastifyInstance } from "fastify";
import type { NetworkOfRequest } from "../access/network.js";
import type { Auth } from "../auth/sessions.js";
import { isAllowedOrigin } from "../csrf.js";

// `GET /api/docker/logs/<stack>.txt`: the last 24 hours (or `?since=<epoch ms>`) of the logs of a stack's containers as
// plain text, as an attachment. Container logs are the owner's data: the route needs the session cookie and an
// allow-listed Origin (or, for a plain link click that sends none, Referer), like the other downloads, and the text is
// built in memory for this one response and kept nowhere.

const DAY_MS = 24 * 60 * 60 * 1000;
/** The text of one download stops here (with a last line saying so). */
export const MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024;
const FILE = /^([A-Za-z0-9_-]{1,63})\.txt$/;

function refererOrigin(referer: string | string[] | undefined): string | null {
	if (typeof referer !== "string") return null;
	try {
		return new URL(referer).origin;
	} catch {
		return null;
	}
}

export function registerLogsDownload(
	app: FastifyInstance,
	deps: {
		docker: () => Pick<DockerDriver, "containers" | "logs"> | undefined;
		auth: Auth;
		networkOf: NetworkOfRequest;
		origins: readonly string[];
		clock: () => number;
		/** False when the owner switched the Docker feature off. */
		enabled?: () => boolean;
	},
): void {
	app.get<{ Params: { file: string }; Querystring: { since?: string } }>(
		"/api/docker/logs/:file",
		async (request, reply) => {
			const cookie = request.headers.cookie;
			const session = cookie
				? deps.auth.validate(cookie, deps.networkOf(request.raw))
				: null;
			if (!session || !deps.auth.isActive(session.id))
				return reply.code(401).send({ error: "Sign in first" });
			const origin = request.headers.origin;
			const fromPage =
				origin !== undefined
					? isAllowedOrigin(deps.origins, origin)
					: (() => {
							const ref = refererOrigin(request.headers.referer);
							return ref !== null && deps.origins.includes(ref);
						})();
			if (!fromPage) return reply.code(403).send({ error: "Forbidden" });
			const docker = deps.docker();
			if ((deps.enabled && !deps.enabled()) || !docker)
				return reply.code(404).send({ error: "No such stack" });
			const named = FILE.exec(request.params.file);
			const stack = StackName.safeParse(named?.[1]);
			if (!stack.success)
				return reply.code(404).send({ error: "No such stack" });
			const now = deps.clock();
			let since = now - DAY_MS;
			if (request.query.since !== undefined) {
				const asked = Number(request.query.since);
				if (!Number.isInteger(asked) || asked < 0 || asked > now)
					return reply.code(400).send({ error: "since must be a time" });
				since = asked;
			}
			let containers: Awaited<ReturnType<DockerDriver["containers"]>>;
			try {
				containers = await docker.containers({
					project: stack.data,
					all: true,
				});
			} catch (error) {
				// an app of another box is read from there: away, it says so
				if (error instanceof NeoError && error.code === "UNAVAILABLE")
					return reply.code(503).send({ error: error.message });
				throw error;
			}
			if (containers.length === 0)
				return reply.code(404).send({ error: "No such stack" });
			const names = new Map(
				containers.flatMap((c) => [
					[c.id, c.service ?? c.name] as const,
					[c.name, c.service ?? c.name] as const,
				]),
			);
			const out: string[] = [];
			let bytes = 0;
			let cut = false;
			let halt = () => {};
			const handle = docker.logs(
				containers.map((c) => c.id),
				{ tail: 100_000, since, follow: false },
				(l) => {
					if (cut) return;
					const line = `${new Date(l.at).toISOString()} ${
						names.get(l.container) ?? l.container
					} ${l.stream} ${l.text}\n`;
					bytes += Buffer.byteLength(line);
					if (bytes > MAX_DOWNLOAD_BYTES) {
						cut = true;
						out.push("[the download stops here: it reached its size limit]\n");
						halt();
						return;
					}
					out.push(line);
				},
			);
			halt = handle.stop;
			if (cut) halt();
			request.raw.once("close", () => handle.stop());
			await handle.done;
			return reply
				.header("content-type", "text/plain; charset=utf-8")
				.header(
					"content-disposition",
					`attachment; filename="${stack.data}-logs.txt"`,
				)
				.header("cache-control", "no-store")
				.send(out.join(""));
		},
	);
}

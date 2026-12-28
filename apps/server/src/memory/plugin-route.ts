import type { IncomingMessage } from "node:http";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Bundle } from "../claude-view/plugin/bundle.js";
import { ingressOf } from "../ingress/mark.js";
import { isLoopback, unmapAddress } from "../terminal/transport.js";
import { CLI_PATH, type CliFiles, readCli } from "./cli.js";
import {
	connectScript,
	expiredScript,
	installScript,
} from "./connect-script.js";
import type { Devices } from "./devices.js";
import {
	createPluginPackage,
	MARKETPLACE_PATH,
	zipPath,
} from "./plugin-package.js";

// What a computer fetches to be connected: the script of "Add a computer" (`/memory/connect/<code>`), the marketplace file
// and the plugin's zip. No sign-in: the marketplace and the zip hold nothing secret, and the script is good only with its
// code. Guarded like the device routes: the private listener behind Caddy on loopback, never the tunnel, never the LAN port.

export const MEMORY_CONNECT_PATH = "/memory/connect";

export interface MemoryPluginDeps {
	devices: Pick<Devices, "open">;
	/** The panel's private address; undefined while there are no private names, and then nothing is served. */
	origin(): string | undefined;
	/** Whether a browser's `Origin` is one of the panel's own. A request without one is not a browser's. */
	originAllowed(origin: string | undefined): boolean;
	peerAddress?: (request: IncomingMessage) => string | undefined;
	bundle?: Bundle;
	/** The `neod` command; null: none is offered. Read from the files beside neod where not given. */
	cli?: CliFiles | null;
}

export function registerMemoryPluginRoute(
	app: FastifyInstance,
	deps: MemoryPluginDeps,
): void {
	const plugin = createPluginPackage(deps.bundle);
	const cli = deps.cli === undefined ? readCli() : (deps.cli ?? undefined);

	/** The address to serve from, or undefined after the request was refused. */
	const admit = (
		request: FastifyRequest,
		reply: FastifyReply,
	): string | undefined => {
		const peer =
			deps.peerAddress?.(request.raw) ?? request.raw.socket.remoteAddress;
		reply.header("cache-control", "no-store");
		const origin = deps.origin();
		if (
			request.headers["x-neo-listener"] !== "internal" ||
			ingressOf(request.raw) === "tunnel" ||
			!peer ||
			!isLoopback(unmapAddress(peer)) ||
			!origin
		) {
			reply.code(404).send({ error: "not-found" });
			return undefined;
		}
		if (
			request.headers.origin !== undefined &&
			!deps.originAllowed(request.headers.origin)
		) {
			reply.code(403).send({ error: "forbidden" });
			return undefined;
		}
		return origin;
	};

	// the code is part of the address: `warn` keeps the request lines of this route out of the log
	app.get<{ Params: { "*": string } }>(
		`${MEMORY_CONNECT_PATH}/*`,
		{ logLevel: "warn" },
		(request, reply) => {
			const origin = admit(request, reply);
			if (!origin) return reply;
			const code = request.params["*"];
			reply.type("text/plain; charset=utf-8");
			// the command alone, for a computer connected before: no code, and nothing secret
			if (code === "cli" && cli)
				return reply.send(installScript({ origin, sums: cli.sums }));
			return reply.send(
				/^[A-Z0-9]{1,64}$/.test(code) && deps.devices.open(code)
					? connectScript({ origin, code, sums: cli?.sums })
					: expiredScript(),
			);
		},
	);

	app.get<{ Params: { name: string } }>(
		`${CLI_PATH}/:name`,
		(request, reply) => {
			if (!admit(request, reply)) return reply;
			// the checksums, by which `neod update` knows what it has and what arrived
			if (request.params.name === "sums" && cli)
				return reply.type("text/plain; charset=utf-8").send(
					Object.entries(cli.sums)
						.map(([name, sum]) => `${sum}  ${name}\n`)
						.join(""),
				);
			const file = cli?.read(request.params.name);
			if (!file) return reply.code(404).send({ error: "not-found" });
			return reply.type("application/octet-stream").send(file);
		},
	);

	app.get(MARKETPLACE_PATH, (request, reply) => {
		const origin = admit(request, reply);
		if (!origin) return reply;
		return reply
			.type("application/json; charset=utf-8")
			.send(plugin.marketplace(origin));
	});

	app.get(zipPath(plugin.version), (request, reply) => {
		if (!admit(request, reply)) return reply;
		return reply.type("application/zip").send(plugin.zip);
	});
}

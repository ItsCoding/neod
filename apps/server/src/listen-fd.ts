import { once } from "node:events";
import type { FastifyInstance } from "fastify";

// How a public service of neod listens (neo Drop's, the sign-in's): on the one socket systemd passes it.

/** The first file descriptor systemd passes to a service (SD_LISTEN_FDS_START). */
const SD_LISTEN_FDS_START = 3;

/** Where a public service accepts connections. */
export type ListenTarget =
	{ kind: "fd"; fd: number } | { kind: "tcp"; port: number };

/**
 * Where the service listens. In the unit it is the one socket that its `.socket` unit passes (systemd sets `LISTEN_PID` to
 * the pid of the service and `LISTEN_FDS=1`): the service has no TCP port, no socket path and no way to make one (the unit
 * allows AF_UNIX only, and denies every IP address). A TCP port on loopback is for the tests and a development setup only
 * (the variable `portVariable`; the unit never sets it, and verify.sh checks that). Neither: the service does not start.
 */
export function listenTargetOf<Name extends string>(
	env: { LISTEN_FDS?: string; LISTEN_PID?: string } & {
		[N in Name]?: number;
	},
	pid: number,
	portVariable: Name,
): ListenTarget {
	if (env.LISTEN_FDS !== undefined) {
		if (env.LISTEN_PID !== String(pid) || env.LISTEN_FDS !== "1") {
			throw new Error(
				"LISTEN_FDS is not for this process or does not name exactly one socket",
			);
		}
		return { kind: "fd", fd: SD_LISTEN_FDS_START };
	}
	const port: number | undefined = env[portVariable];
	if (port !== undefined) return { kind: "tcp", port };
	throw new Error(
		`nothing to listen on: no socket from systemd (LISTEN_FDS) and no ${portVariable}`,
	);
}

/**
 * Starts listening. Not `app.listen({ fd })`: Fastify reads the address of the listening server to log it, and a unix socket has
 * none it can use.
 */
export async function listenOn(
	app: FastifyInstance,
	target: ListenTarget,
): Promise<void> {
	await app.ready();
	const listening = once(app.server, "listening");
	if (target.kind === "fd") app.server.listen({ fd: target.fd });
	// Loopback only: this is the test and development path.
	else app.server.listen({ port: target.port, host: "127.0.0.1" });
	await listening;
}

import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import type { FastifyInstance } from "fastify";

// Test support for `guest-walk.test.ts`: finds every server neod builds and every place in the source that could open one,
// and asks each door twice, with what a guest holds and with nothing. No production file imports this.

export interface SeenRoute {
	method: string;
	url: string;
	websocket: boolean;
}

export interface SeenServer {
	app: FastifyInstance;
	routes: SeenRoute[];
}

/** Records every Fastify instance made from now on, with its routes. */
export function recordServers(): {
	instances(): SeenServer[];
	stop(): void;
} {
	const found: SeenServer[] = [];
	const onInit = (message: unknown) => {
		const { fastify } = message as { fastify: FastifyInstance };
		const routes: SeenRoute[] = [];
		found.push({ app: fastify, routes });
		fastify.addHook("onRoute", (route) => {
			const websocket = (route as { websocket?: boolean }).websocket === true;
			for (const method of [route.method].flat())
				routes.push({ method, url: route.url, websocket });
		});
	};
	subscribe("fastify.initialization", onInit);
	return {
		instances: () => found,
		stop: () => {
			unsubscribe("fastify.initialization", onInit);
		},
	};
}

export interface Credential {
	name: string;
	headers: Record<string, string>;
	/**
	 * The same places holding values nobody was given. Some routes refuse an unknown bearer or cookie in another way than
	 * none at all; what was held may be refused like that too.
	 */
	forged?: Record<string, string>;
}

export interface Reply {
	status: number;
	body: string;
}

const ANSWER_MS = 2_000;

async function answered(asked: Promise<Reply>): Promise<Reply | null> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			asked,
			new Promise<null>((resolve) => {
				timer = setTimeout(() => resolve(null), ANSWER_MS);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

const refuses = (reply: Reply) => reply.status === 401 || reply.status === 403;
const same = (a: Reply, b: Reply) => a.status === b.status && a.body === b.body;

/**
 * One finding per credential that got something a stranger did not, and one when a stranger is answered and `open` does not
 * say so. A stranger is somebody with nothing, or with made-up values in the same places who is refused. A request that
 * does not end is a finding too.
 */
export async function compare(
	name: string,
	ask: (credential: Credential | null) => Promise<Reply>,
	credentials: readonly Credential[],
	open: ReadonlyMap<string, number>,
): Promise<string[]> {
	const stranger = await answered(ask(null));
	if (!stranger) return [`${name}: no answer to a stranger`];
	const findings: string[] = [];
	if (!refuses(stranger) && open.get(name) !== stranger.status)
		findings.push(`${name}: a stranger is answered ${stranger.status}`);
	for (const credential of credentials) {
		const reply = await answered(ask(credential));
		if (!reply) {
			findings.push(`${name}: ${credential.name} got no answer`);
			continue;
		}
		if (same(reply, stranger)) continue;
		const forged = credential.forged
			? await answered(
					ask({ name: credential.name, headers: credential.forged }),
				)
			: null;
		if (forged && refuses(forged) && same(reply, forged)) continue;
		findings.push(
			`${name}: ${credential.name} got ${reply.status}, a stranger ${stranger.status}`,
		);
	}
	return findings;
}

/** What opens a socket in this code base: a server of Node or Fastify, a datagram socket, a websocket server. */
const OPENS_A_SOCKET =
	/(createServer|createHttpsServer|createSecureServer|createSocket|\bfastify|\bFastify)\(|new WebSocketServer\(/;
const SOURCE = /\.(ts|tsx|mts|js|mjs)$/;
/** Tests and stand-ins for tests: nothing of them runs on a server. */
const NOT_SHIPPED =
	/\.test\.|(^|\/)(mock[^/]*|test-harness\.ts|test-support\.ts)(\/|$)|\.d\.ts$/;

/** Every source file of the server and the packages that could open a socket, as paths from the repository's root. */
export function serverFiles(repo: string): string[] {
	const roots = [
		"apps/server/src",
		...readdirSync(join(repo, "packages")).map(
			(name) => `packages/${name}/src`,
		),
	];
	const found: string[] = [];
	for (const root of roots) {
		let entries: string[];
		try {
			entries = readdirSync(join(repo, root), {
				recursive: true,
				encoding: "utf8",
			});
		} catch {
			continue;
		}
		for (const entry of entries) {
			const path = relative(repo, join(repo, root, entry))
				.split(sep)
				.join("/");
			if (!SOURCE.test(path) || NOT_SHIPPED.test(path)) continue;
			if (OPENS_A_SOCKET.test(readFileSync(join(repo, path), "utf8")))
				found.push(path);
		}
	}
	return found.sort();
}

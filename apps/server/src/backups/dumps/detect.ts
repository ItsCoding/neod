import { Writable } from "node:stream";
import type { DumpEngine } from "@neo/shared";
import { ENV_KEYS_SCRIPT, shArgv } from "./scripts.js";
import type { DumpTransport } from "./transport.js";

// Which services of a stack are databases that can be dumped (B5): by the name of their image, and for images with another name
// by the names (never the values) of the container's environment variables.

/** What detection knows about one service of a stack. `container` is null when the service has none (it is not running). */
export interface DetectService {
	service: string;
	container: string | null;
	image: string | null;
	/** The names of the container's environment variables. */
	envKeys?: readonly string[] | undefined;
	/** The container's ports as Docker lists them (`5432/tcp`, `8080->80/tcp`). */
	ports?: readonly string[] | undefined;
}

export interface DetectedDatabase {
	service: string;
	container: string | null;
	engine: DumpEngine;
}

/** The repository name of an image without registry, tag and digest, in lower case: `postgis/postgis:16@sha…` is `postgis`. */
function baseName(image: string): string {
	const withoutDigest = image.split("@")[0] ?? "";
	const last = withoutDigest.split("/").pop() ?? "";
	return (last.split(":")[0] ?? "").toLowerCase();
}

const POSTGRES_IMAGES =
	/^(postgres(ql)?|postgis|timescaledb(-ha)?|pgvecto-rs|pgvector|pgautoupgrade)$/;
const MARIADB_IMAGES = /^(mariadb|mariadb-server)$/;
const MYSQL_IMAGES = /^(mysql|mysql-server|percona|percona-server)$/;

export function engineOfImage(image: string | null): DumpEngine | null {
	if (!image) return null;
	const base = baseName(image);
	if (POSTGRES_IMAGES.test(base)) return "postgres";
	if (MARIADB_IMAGES.test(base)) return "mariadb";
	if (MYSQL_IMAGES.test(base)) return "mysql";
	return null;
}

const hasPort = (ports: readonly string[], port: number): boolean =>
	ports.some((p) => new RegExp(`(^|->)${port}/tcp$`).test(p));

const POSTGRES_SERVER_KEYS = [
	"POSTGRES_PASSWORD",
	"POSTGRES_PASSWORD_FILE",
	"POSTGRES_HOST_AUTH_METHOD",
];
const MARIADB_SERVER_KEYS = [
	"MARIADB_ROOT_PASSWORD",
	"MARIADB_ROOT_PASSWORD_FILE",
	"MARIADB_ROOT_PASSWORD_HASH",
	"MARIADB_ALLOW_EMPTY_ROOT_PASSWORD",
	"MARIADB_RANDOM_ROOT_PASSWORD",
];
const MYSQL_SERVER_KEYS = [
	"MYSQL_ROOT_PASSWORD",
	"MYSQL_ROOT_PASSWORD_FILE",
	"MYSQL_ALLOW_EMPTY_PASSWORD",
	"MYSQL_RANDOM_ROOT_PASSWORD",
];

/**
 * The engine a container's environment names, when it also listens on the engine's port. The variables that start a database
 * (`POSTGRES_PASSWORD`, `MYSQL_ROOT_PASSWORD`, …) are also set on apps that only connect to one, so an app that names a host to
 * connect to (`POSTGRES_HOST`) or does not listen on the port is not taken for the database.
 */
export function engineOfEnv(
	keys: readonly string[],
	ports: readonly string[],
): DumpEngine | null {
	const has = (names: string[]) => names.some((n) => keys.includes(n));
	if (
		has(POSTGRES_SERVER_KEYS) &&
		!keys.includes("POSTGRES_HOST") &&
		hasPort(ports, 5432)
	)
		return "postgres";
	if (hasPort(ports, 3306)) {
		if (has(MARIADB_SERVER_KEYS)) return "mariadb";
		if (has(MYSQL_SERVER_KEYS)) return "mysql";
	}
	return null;
}

/** The databases among a stack's services, in the order given. */
export function detectDatabases(
	services: readonly DetectService[],
): DetectedDatabase[] {
	const out: DetectedDatabase[] = [];
	const seen = new Set<string>();
	for (const s of services) {
		if (seen.has(s.service)) continue;
		const engine =
			engineOfImage(s.image) ?? engineOfEnv(s.envKeys ?? [], s.ports ?? []);
		if (!engine) continue;
		seen.add(s.service);
		out.push({ service: s.service, container: s.container, engine });
	}
	return out;
}

const KEY = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ENV_PROBE_MAX_BYTES = 64 * 1024;

/**
 * The names of a container's environment variables. The fixed script prints the names only, so no value ever leaves the
 * container; a container that cannot run it (no shell, not running) answers with no names.
 */
export async function probeEnvKeys(
	transport: DumpTransport,
	container: string,
	signal: AbortSignal,
): Promise<string[]> {
	let text = "";
	const stdout = new Writable({
		write(chunk, _encoding, done) {
			if (text.length < ENV_PROBE_MAX_BYTES) text += String(chunk);
			done();
		},
	});
	try {
		const done = await transport.exec(container, shArgv(ENV_KEYS_SCRIPT), {
			stdout,
			signal,
			stderrMaxBytes: 256,
		});
		if (done.code !== 0) return [];
	} catch {
		return [];
	}
	return [...new Set(text.split("\n").map((l) => l.trim()))].filter((l) =>
		KEY.test(l),
	);
}

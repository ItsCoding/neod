import { type KnownHost, NeoError } from "@neo/shared";
import { and, asc, eq } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { knownHost } from "../db/schema.js";
import { fingerprintOf } from "../secrets/sshkey.js";
import type { Actor } from "./keys.js";

// What would change the meaning of the first known_hosts field: separators, wildcards, negation, hashing, brackets.
const UNSAFE_HOST = /[\s\p{Cc},*?!|@#[\]]/u;
const KEY_TYPE = /^[a-z0-9@.-]{1,64}$/;

const normalize = (host: string) => host.toLowerCase();

export function assertSafeHost(host: string, port: number): void {
	if (
		host === "" ||
		host.length > 255 ||
		UNSAFE_HOST.test(host) ||
		!Number.isInteger(port) ||
		port < 1 ||
		port > 65_535
	) {
		throw new NeoError("INVALID", "Not a valid host and port");
	}
}

/** The first field of a known_hosts line: the bare host on port 22, `[host]:port` otherwise. */
const pattern = (host: string, port: number) =>
	port === 22 ? host : `[${host}]:${port}`;

export function listKnownHosts(db: Db): KnownHost[] {
	return db
		.select()
		.from(knownHost)
		.orderBy(asc(knownHost.host), asc(knownHost.port), asc(knownHost.keyType))
		.all()
		.map((row) => ({
			host: row.host,
			port: row.port,
			keyType: row.keyType,
			fingerprint: row.fingerprint,
			firstSeenAt: row.firstSeenAt,
		}));
}

/** Forgets every key of the host on that port: the next connection trusts what it sees first. */
export function removeKnownHost(
	db: Db,
	now: number,
	who: Actor,
	host: string,
	port: number,
): void {
	const changes = db
		.delete(knownHost)
		.where(and(eq(knownHost.host, normalize(host)), eq(knownHost.port, port)))
		.run().changes;
	if (changes === 0) throw new NeoError("NOT_FOUND", "No such known host");
	writeAudit(db, now, {
		...who,
		action: "known-host.removed",
		target: `${normalize(host)}:${port}`,
	});
}

/** The stored keys of the host in known_hosts format. ssh refuses a server whose key differs from one of these. */
export function seedKnownHosts(db: Db, host: string, port: number): string {
	assertSafeHost(host, port);
	return db
		.select()
		.from(knownHost)
		.where(and(eq(knownHost.host, normalize(host)), eq(knownHost.port, port)))
		.orderBy(asc(knownHost.keyType))
		.all()
		.map((row) => `${pattern(normalize(host), port)} ${row.publicKey}\n`)
		.join("");
}

/** `type base64` of a known_hosts line whose blob really is a key of that type, or undefined. */
function parseLine(
	line: string,
): { keyType: string; blob: Buffer } | undefined {
	const [hosts, keyType, base64] = line.trim().split(/\s+/);
	// Markers (@cert-authority, @revoked) and comments are not host keys.
	if (!hosts || hosts.startsWith("#") || hosts.startsWith("@"))
		return undefined;
	if (!keyType || !base64 || !KEY_TYPE.test(keyType)) return undefined;
	const blob = Buffer.from(base64, "base64");
	if (blob.length < 8 || blob.length > 16_384) return undefined;
	const length = blob.readUInt32BE(0);
	if (blob.subarray(4, 4 + length).toString("latin1") !== keyType)
		return undefined;
	return { keyType, blob };
}

/**
 * Trust on first use: records the keys ssh added to the file, for this host and port. A key already stored for the
 * same type is left as it is (the file was seeded with it, ssh would have refused a different one). Returns how many are new.
 * The host field of the lines is ignored: ssh may have hashed it, and the file only ever concerned this target.
 */
export function recordNewHostKeys(
	db: Db,
	now: number,
	host: string,
	port: number,
	fileText: string,
): number {
	assertSafeHost(host, port);
	let added = 0;
	db.$client
		.transaction(() => {
			for (const line of fileText.split("\n")) {
				const parsed = parseLine(line);
				if (!parsed) continue;
				const changes = db
					.insert(knownHost)
					.values({
						host: normalize(host),
						port,
						keyType: parsed.keyType,
						fingerprint: fingerprintOf(parsed.blob),
						publicKey: `${parsed.keyType} ${parsed.blob.toString("base64")}`,
						firstSeenAt: now,
					})
					.onConflictDoNothing()
					.run().changes;
				if (changes > 0) {
					added += 1;
					writeAudit(db, now, {
						actor: "terminal",
						action: "known-host.added",
						target: `${normalize(host)}:${port}`,
					});
				}
			}
		})
		.immediate();
	return added;
}

/** The `SHA256:` fingerprints of the host keys in a known_hosts file, in file order. */
export function fingerprintsInFile(fileText: string): string[] {
	const found: string[] = [];
	for (const line of fileText.split("\n")) {
		const parsed = parseLine(line);
		if (parsed) found.push(fingerprintOf(parsed.blob));
	}
	return found;
}

/** True when ssh's stderr says the server's key differs from the stored one (a refusal, not a glitch). */
export function isHostKeyChanged(stderr: string): boolean {
	return /REMOTE HOST IDENTIFICATION HAS CHANGED|Host key for .+ has changed/.test(
		stderr,
	);
}

import { createReadStream } from "node:fs";
import { PassThrough } from "node:stream";
import { createGunzip } from "node:zlib";
import type { DumpEngine } from "@neo/shared";
import { loadScript, MYSQL_AFTER_LOAD, shArgv } from "./scripts.js";
import type { DumpTransport } from "./transport.js";

// Loading a dump back into its database (B5): the file is unpacked as it is read and piped into the fixed load script of the
// container (`scripts.ts`), whose client reads the dump from its standard input. The credentials are read inside the container.

export interface LoadTarget {
	service: string;
	container: string;
	engine: DumpEngine;
}

const HEAD_BYTES = 4096;
const MESSAGE_MAX = 300;

/** The family of a dump by its first lines: Postgres, or MySQL / MariaDB (their dumps are loaded the same way). */
export function dumpEngineOf(head: string): "postgres" | "mysql" | null {
	if (/^-- PostgreSQL database (cluster )?dump/m.test(head)) return "postgres";
	if (/^-- (MySQL|MariaDB) dump/m.test(head)) return "mysql";
	return null;
}

const FAMILY = {
	postgres: "Postgres",
	mysql: "MySQL or MariaDB",
} as const;

/** The first bytes of the unpacked dump, to tell what it is before anything is sent to a database. */
async function readHead(file: string): Promise<string> {
	const gunzip = createGunzip();
	const input = createReadStream(file);
	return new Promise((resolve, reject) => {
		let head = "";
		const done = (error: Error | null) => {
			input.destroy();
			gunzip.destroy();
			if (error) reject(error);
			else resolve(head);
		};
		gunzip.on("data", (chunk: Buffer) => {
			head += chunk.toString("utf8");
			if (head.length >= HEAD_BYTES) done(null);
		});
		gunzip.on("end", () => done(null));
		gunzip.on("error", (error) => done(error));
		input.on("error", (error) => done(error));
		input.pipe(gunzip);
	});
}

const failure = (service: string, why: string): Error =>
	new Error(`Loading the dump into ${service} failed: ${why}`);

/** The last two non-empty lines of a command's standard error, on one line, without control characters. */
function words(stderr: string): string {
	return (
		stderr
			// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters of a command's output are removed
			.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
			.split("\n")
			.map((l) => l.trim())
			.filter((l) => l !== "")
			.slice(-2)
			.join("; ")
			.slice(0, MESSAGE_MAX)
	);
}

/** The known reasons that an owner can act on, in words; empty when the output is none of them. */
function explain(stderr: string): string {
	if (/is being accessed by other users/.test(stderr))
		return `a database of the dump could not be replaced because it still has open connections (stop what is connected to it, then load again); ${words(stderr)}`.slice(
			0,
			MESSAGE_MAX + 120,
		);
	return "";
}

/**
 * Loads the dump file (`<service>.sql.gz`) into the database of `target`. Refuses a file that is damaged, is not one of neo's
 * dumps or is of another engine, before any byte is sent. The client stops at its first error and the load then fails with it
 * (Postgres' own role statements that cannot work are taken out by the load script, see `scripts.ts`); a load that returns is a
 * load without errors (`messages` is kept for the job's result and is 0).
 */
export async function loadDump(
	transport: DumpTransport,
	target: LoadTarget,
	file: string,
	signal: AbortSignal,
): Promise<{ messages: number }> {
	const { service } = target;
	let head: string;
	try {
		head = await readHead(file);
	} catch {
		throw failure(service, "the dump file is damaged");
	}
	const family = dumpEngineOf(head);
	if (!family)
		throw failure(service, "the file is not a database dump made by neod");
	const wanted = target.engine === "postgres" ? "postgres" : "mysql";
	if (family !== wanted)
		throw failure(
			service,
			`the file is a ${FAMILY[family]} dump, but ${service} is ${FAMILY[wanted]}`,
		);

	const stdin = new PassThrough();
	// a transport that is not reading any more must not turn the failure below into an unhandled error
	stdin.on("error", () => {});
	let broken = false;
	const gunzip = createGunzip();
	gunzip.on("error", (error) => {
		broken = true;
		stdin.destroy(error);
	});
	gunzip.on("end", () => {
		if (!broken) {
			if (target.engine !== "postgres") stdin.write(MYSQL_AFTER_LOAD);
			stdin.end();
		}
	});
	gunzip.pipe(stdin, { end: false });
	const source = createReadStream(file);
	source.on("error", (error) => {
		broken = true;
		stdin.destroy(error);
	});
	source.pipe(gunzip);
	try {
		const done = await transport.exec(
			target.container,
			shArgv(loadScript(target.engine)),
			{ stdin, signal, stderrMaxBytes: 16 * 1024 },
		);
		if (broken) throw failure(service, "the dump file is damaged");
		if (done.code === null) throw failure(service, "it was stopped");
		// The client stops at its first error (psql with ON_ERROR_STOP, mysql without --force), so an error is a failed load.
		// One that was printed all the same with exit code 0 is one too: nothing is explained away as "normal".
		const errors = done.stderr.split("\n").filter((l) => /\bERROR\b/.test(l));
		if (done.code !== 0 || errors.length > 0)
			throw failure(
				service,
				`${explain(done.stderr) || words(done.stderr) || `the command stopped with code ${done.code}`} (the database may hold part of the dump)`,
			);
		return { messages: 0 };
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Loading the dump"))
			throw error;
		throw failure(
			service,
			words(error instanceof Error ? error.message : String(error)) ||
				"the command could not be run",
		);
	} finally {
		source.destroy();
		gunzip.destroy();
	}
}

// Entry of a job process: `node dist/jobs/entry.js <kind> <id>`. A runner starts it (ChildRunner, SystemdRunner);
// everything it prints is redacted before it reaches the job's `log`, and its result goes to the job directory.

import { realpathSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { cleanBoxKeyLeftovers, createHost, type HostDrivers } from "@neo/host";
import { JobId, type JobStep, NeoError } from "@neo/shared";
import { wallOptions } from "../stacks/wall-options.js";
import {
	readRunningRelease,
	releaseRootOfModule,
} from "../updates/releases.js";
import { attachJobBoxes, type JobBoxes } from "./boxes.js";
import {
	jobDir,
	jobKeyDir,
	readParams,
	takeBoxCredentials,
	writeProgress,
	writeStatus,
} from "./files.js";
import { enabledJobKinds } from "./kinds/index.js";
import { vmLayerJob } from "./kinds/vm-layer.js";
import { LineRedactor, redact } from "./redact.js";
import type { JobContext, JobImpl } from "./service.js";

const DEFAULT_ROOT = "/var/lib/neo/jobs";

interface Writable {
	write(...args: never[]): boolean;
}

/**
 * Replaces `stream.write` with a writer that redacts every chunk (a key block split across chunks included).
 * Returns the function that flushes the unterminated rest at the end.
 */
export function installRedaction(stream: Writable): () => void {
	const original = (stream.write as (...args: unknown[]) => boolean).bind(
		stream,
	);
	const redactor = new LineRedactor();
	const decoder = new StringDecoder("utf8");
	(stream as { write: unknown }).write = (
		chunk: string | Uint8Array,
		a?: unknown,
		b?: unknown,
	): boolean => {
		const done =
			typeof a === "function" ? a : typeof b === "function" ? b : undefined;
		const text =
			typeof chunk === "string" ? chunk : decoder.write(Buffer.from(chunk));
		return original(redactor.push(text), "utf8", done);
	};
	return () => {
		const rest = redactor.flush() + decoder.end();
		if (rest) original(redact(rest));
	};
}

export interface ExecuteOptions {
	kind: string;
	id: string;
	root: string;
	host: HostDrivers;
	impls: JobImpl<unknown>[];
	signal: AbortSignal;
	/** One line of the job's own log. */
	log(line: string): void;
}

const CANCELLED = "cancelled";

/** Runs one job to its end and writes `progress` and `status`; returns the exit code (0 succeeded, 1 failed). */
export async function execute(options: ExecuteOptions): Promise<number> {
	const { kind, id, root, signal } = options;
	const fail = (message: string): number => {
		writeStatus(root, id, { state: "failed", message, result: null });
		return 1;
	};
	const impl = options.impls.find((candidate) => candidate.kind === kind);
	if (!impl) return fail(`unknown job kind: ${kind}`);
	let params: unknown;
	try {
		const parsed = impl.params.safeParse(readParams(root, id));
		if (!parsed.success) return fail("invalid job parameters");
		params = parsed.data;
	} catch {
		return fail("the job parameters could not be read");
	}
	let steps: JobStep[] = impl
		.steps(params)
		.map((label) => ({ label, state: "pending" }));
	let progress: number | null = null;
	let message = "";
	const persist = () => writeProgress(root, id, { progress, message, steps });
	const ctx: JobContext<unknown> = {
		id,
		params,
		host: options.host,
		signal,
		progress: (percent, text) => {
			progress =
				percent === null || Number.isNaN(percent)
					? null
					: Math.min(100, Math.max(0, percent));
			message = text;
			persist();
		},
		step: (index, state) => {
			if (!steps[index]) return;
			steps = steps.map((s, i) => (i === index ? { ...s, state } : s));
			persist();
		},
		log: options.log,
		dir: jobDir(root, id),
	};
	try {
		persist();
		const result = (await impl.run(ctx)) ?? null;
		writeStatus(root, id, { state: "succeeded", message, result });
		return 0;
	} catch (error) {
		// The message only: no stack, no cause.
		const text = error instanceof Error ? error.message : String(error);
		return fail(
			signal.aborted
				? CANCELLED
				: redact(text).slice(0, 500) || "The job failed",
		);
	}
}

/** What a unit can run: the panel's job kinds, and `vm-layer`, which only the agent of a second box starts. */
export const unitImpls = (): JobImpl<unknown>[] => [
	...enabledJobKinds(),
	vmLayerJob as JobImpl<unknown>,
];

async function main(): Promise<void> {
	const [kind, id] = process.argv.slice(2);
	if (!kind || !id || !JobId.safeParse(id).success) {
		process.stderr.write("usage: entry.js <kind> <id>\n");
		process.exit(2);
	}
	const root = process.env.NEO_JOBS_DIR ?? DEFAULT_ROOT;
	// the keys for the boxes this job works on are read, and their file deleted, before anything else happens
	const credentials = takeBoxCredentials(root, id);
	const flushOut = installRedaction(process.stdout);
	const flushErr = installRedaction(process.stderr);
	const controller = new AbortController();
	for (const signal of ["SIGTERM", "SIGINT"] as const)
		process.once(signal, () => controller.abort());
	const host = createHost(
		{ NEO_HOST: process.env.NEO_HOST === "mock" ? "mock" : "real" },
		{
			vm: { tpmLiveSnapshots: process.env.NEO_TPM_LIVE_SNAPSHOTS === "1" },
			docker: wallOptions(process.env),
		},
	);
	let boxes: JobBoxes | null = null;
	let code: number;
	try {
		// A key of an earlier process of this job is not left lying around (this folder is the job's own).
		await cleanBoxKeyLeftovers(jobDir(root, id));
		boxes = await attachJobBoxes(host, credentials, {
			release: readRunningRelease(
				releaseRootOfModule(),
				"0.0.0",
				"/nonexistent",
			).version,
			// the unit's runtime directory (memory) when systemd made one: it is removed with the unit, whatever ends it
			tmpDir: jobKeyDir(root, id),
		});
		code = await execute({
			kind,
			id,
			root,
			host,
			impls: unitImpls(),
			signal: controller.signal,
			log: (line) => void process.stdout.write(`${line}\n`),
		});
	} catch (error) {
		// a box that could not be reached: the job fails before it starts, with the words of the error only
		writeStatus(root, id, {
			state: "failed",
			message:
				error instanceof NeoError
					? redact(error.message).slice(0, 500)
					: "The boxes of the job could not be reached",
			result: null,
		});
		code = 1;
	} finally {
		await boxes?.stop();
	}
	flushOut();
	flushErr();
	process.stdout.write("", () => process.exit(code));
}

const self = process.argv[1];
if (self && import.meta.url === pathToFileURL(realpathSync(self)).href) {
	void main();
}

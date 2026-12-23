import { createHash } from "node:crypto";
import {
	AGENT_MAX_LINE_BYTES,
	type BoxId,
	type BoxJobState,
	type BoxJobStatus,
	NeoError,
	parseWireLine,
	type StackApplyStartArgs,
	StackApplyStarted,
	type StackCheck,
} from "@neo/shared";
import type { BoxConnection } from "./connection.js";
import { LineReader } from "./lines.js";

// Box 1's side of the stack operations of a second box (`stack.*` and `job.*`, @neo/shared/box-stacks). The connection checks
// every answer against its schema; a box that is away fails each call at once.

/**
 * The line that says what became of a sent input did not come: the box may have it and run it. Every other failure of
 * `applyStart` means nothing runs.
 */
export class BoxAnswerLost extends NeoError {}

export interface BoxStacks {
	check(name: string): Promise<StackCheck>;
	/** Sends the input of an apply; `started` is false when the box already had this job. */
	applyStart(
		job: Pick<StackApplyStartArgs, "jobId" | "stackId" | "name" | "action">,
		input: Buffer,
		signal?: AbortSignal,
	): Promise<{ started: boolean }>;
	status(id: string): Promise<BoxJobStatus>;
	log(
		id: string,
		from: number,
	): Promise<{ text: string; next: number; more: boolean }>;
	cancel(id: string): Promise<void>;
	list(): Promise<{ id: string; kind: string; state: BoxJobState }[]>;
	forget(id: string): Promise<void>;
}

const LOG_PIECE = 128 * 1024;

export function createBoxStacks(o: {
	connection: BoxConnection;
	box: BoxId;
	/** What the owner calls the box. */
	name: string;
}): BoxStacks {
	const conn = o.connection;
	const lost = () =>
		new BoxAnswerLost("UNAVAILABLE", `The connection to ${o.name} was lost.`);
	const strange = () =>
		new NeoError(
			"INTERNAL",
			`${o.name} sent an answer neod does not understand`,
		);
	return {
		check: (name) => conn.request("stack.check", { name }),
		async applyStart(job, input, signal) {
			const stream = await conn.stream(
				"stack.apply.start",
				{
					...job,
					bytes: input.length,
					sha256: createHash("sha256").update(input).digest("hex"),
				},
				{ signal },
			);
			const abort = () => stream.destroy();
			signal?.addEventListener("abort", abort);
			try {
				const reader = new LineReader(stream, AGENT_MAX_LINE_BYTES);
				const answer = reader.readLine().catch(() => null);
				// a box that stops taking bytes says why in its answer; a broken write ends the answer
				stream.write(input, () => {});
				const line = await answer;
				if (line === null) throw lost();
				const parsed = parseWireLine(line, StackApplyStarted);
				if (!parsed.ok) throw new BoxAnswerLost("INTERNAL", strange().message);
				if ("failed" in parsed.value)
					throw new NeoError(
						parsed.value.failed.code,
						// biome-ignore lint/suspicious/noControlCharactersInRegex: the box's text is shown to the owner
						parsed.value.failed.message.replace(/[\x00-\x1f\x7f-\x9f]/g, " "),
					);
				return parsed.value;
			} finally {
				signal?.removeEventListener("abort", abort);
				stream.destroy();
			}
		},
		status: (id) => conn.request("job.status", { id }),
		log: (id, from) => conn.request("job.log", { id, from, max: LOG_PIECE }),
		async cancel(id) {
			await conn.request("job.cancel", { id });
		},
		list: () => conn.request("job.list", {}),
		async forget(id) {
			await conn.request("job.forget", { id });
		},
	};
}

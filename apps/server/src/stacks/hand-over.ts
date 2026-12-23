import { readFileSync } from "node:fs";
import { BoxAnswerLost, type BoxStacks } from "@neo/host";
import {
	BOX_STACK_LIMITS,
	NeoError,
	type StackActionWire,
	type StackApplyInput,
	type StackPlanSummary,
	type StackRemoveWire,
	StackUnitAction,
} from "@neo/shared";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { hashMachineId } from "../agent/ops.js";
import type { Db } from "../db/open.js";
import { job } from "../db/schema.js";
import { ACTIVE_STATES } from "../jobs/store.js";
import { StackStore } from "./store.js";

// The step from this server's plan to the apply on another box (invariant I3): first what is needed to settle it is durable
// here, then the input leaves. From then on only the box's word about the job ends it.

/** The input may have arrived: the server asks the box what became of the job. */
export class HandOverOpen extends Error {}

export function thisMachine(): string {
	try {
		return hashMachineId(readFileSync("/etc/machine-id", "utf8"));
	} catch {
		return "unknown";
	}
}

/** A write that a power cut right after it cannot take back (the file is in WAL mode with `synchronous = NORMAL`). */
export function durably<T>(db: Db, work: () => T): T {
	const client = db.$client;
	const before = client.pragma("synchronous", { simple: true }) as number;
	client.pragma("synchronous = FULL");
	try {
		return client.transaction(work).immediate();
	} finally {
		client.pragma(`synchronous = ${Number(before)}`);
	}
}

export async function handOver(o: {
	db: Db;
	jobId: string;
	/** What the unit there gets: a deploy with its plan, a start or stop, or a removal. */
	input: StackApplyInput | StackActionWire | StackRemoveWire;
	/** A deploy: what must be on the revision before the input leaves. */
	revision?: { stackId: string; rev: number; plan: StackPlanSummary };
	stacks: BoxStacks;
	signal: AbortSignal;
	clock(): number;
}): Promise<void> {
	const action = StackUnitAction.parse(o.input.action);
	const bytes = Buffer.from(JSON.stringify(o.input));
	if (bytes.length > BOX_STACK_LIMITS.INPUT_BYTES)
		throw new NeoError(
			"INVALID",
			"The settings of this app are too large to send to another computer",
		);
	const mine = and(eq(job.id, o.jobId), inArray(job.state, ACTIVE_STATES));
	const mark = (remote: "pending" | null) =>
		o.db
			.update(job)
			.set({ remote, updatedAt: o.clock() })
			.where(
				remote === null
					? and(mine, eq(job.remote, "pending"))
					: and(mine, isNull(job.remote)),
			)
			.run().changes > 0;
	durably(o.db, () => {
		// a cancel that was asked meanwhile is not overwritten: nothing is sent
		if (!mark("pending")) throw new NeoError("CONFLICT", "cancelled");
		const r = o.revision;
		if (r)
			new StackStore(o.db).updateRevision(r.stackId, r.rev, {
				riskKeys: r.plan.riskKeys,
				overrideText: r.plan.overrideText,
				commit: r.plan.commit,
			});
	});
	try {
		await o.stacks.applyStart(
			{
				jobId: o.jobId,
				stackId: o.input.stackId,
				name: o.input.name,
				action,
			},
			bytes,
			o.signal,
		);
	} catch (error) {
		if (error instanceof BoxAnswerLost)
			throw new HandOverOpen(
				"The connection broke while this was sent; neod asks the other computer what became of it",
			);
		// the box said no, or nothing was sent: the job ends here
		mark(null);
		throw error;
	}
}

import { and, eq, gte, isNull, or, sql } from "drizzle-orm";
import {
	batchCostMicros,
	monthStart,
	type Usage,
} from "../../assistant/usage.js";
import type { Db } from "../../db/open.js";
import { memoryRun, memoryRunRequest } from "../../db/schema.js";
import type { PageRequest } from "./prompt.js";

// Pages have their own monthly limit. A request is sent only if what was spent on pages this month, what the requests still
// out can cost at worst and what the new one can cost at worst stay within it.

/**
 * What goes in counts a token for every byte of UTF-8, which no text exceeds (Chinese, emoji or code are far from three
 * characters a token), and the answer is full.
 */
export const worstCaseMicros = (model: string, params: PageRequest): number =>
	batchCostMicros(model, {
		inputTokens: Buffer.byteLength(JSON.stringify(params)),
		outputTokens: params.max_tokens,
		cacheWriteTokens: 0,
		cacheReadTokens: 0,
	});

/**
 * The micro-dollars left for new requests this month; nothing below zero is sent. A request is out until it is settled
 * (`applied_at`), and one of a run that ended without hearing of it counts for the month the run began in.
 */
export function pagesBudget(deps: {
	db: Db;
	usage: Pick<Usage, "sourceMonthMicros">;
	limitUsd: number;
	now: number;
}): number {
	const out =
		deps.db
			.select({
				total: sql<number>`coalesce(sum(${memoryRunRequest.worstMicros}), 0)`,
			})
			.from(memoryRunRequest)
			.innerJoin(memoryRun, eq(memoryRun.id, memoryRunRequest.runId))
			.where(
				and(
					isNull(memoryRunRequest.appliedAt),
					or(
						isNull(memoryRun.endedAt),
						gte(memoryRun.startedAt, monthStart(deps.now)),
					),
				),
			)
			.get()?.total ?? 0;
	return (
		Math.round(deps.limitUsd * 1_000_000) -
		deps.usage.sourceMonthMicros("pages") -
		out
	);
}

/** In the order given; one that is too dear waits, a cheaper one after it may still go. */
export function fit<T extends { worstMicros: number }>(
	budget: number,
	requests: T[],
): { send: T[]; wait: T[] } {
	const send: T[] = [];
	const wait: T[] = [];
	let left = budget;
	for (const request of requests) {
		if (request.worstMicros <= left) {
			left -= request.worstMicros;
			send.push(request);
		} else wait.push(request);
	}
	return { send, wait };
}

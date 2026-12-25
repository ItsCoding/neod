import {
	type MemoryActivityEvent,
	type MemoryActivityReply,
	MemoryActivityRequest,
	type MemoryCountsReply,
	MemoryCountsRequest,
	type MemoryTimelineSettings,
} from "@neo/shared";
import type { FastifyReply } from "fastify";
import type { ApiTokenRow, TokenService } from "../../api-tokens/service.js";
import type { DeviceRow, Devices } from "../devices.js";
import type { Projects } from "../projects.js";
import type { Counts } from "./counts.js";
import type { Activity } from "./store.js";

// `POST /api/memory/device/activity`, behind the same guards as the conversations' routes, and through the same gate: nothing
// is stored without a Yes or "Only facts" (taken only while neod draws facts) for the folder, from a computer that knows when
// that answer began, about a conversation the owner has not deleted. "Only facts" keeps numbers only. Nothing of a body is
// logged.

/** Whether the owner collects what an event tells, from this computer. */
const collected = (
	event: MemoryActivityEvent,
	collect: MemoryTimelineSettings["collect"],
	device: string,
) =>
	event.type === "commit"
		? collect.git
		: event.type === "pr"
			? collect.prs
			: collect.usage && !collect.usageOff.includes(device);

export function receiveActivity(
	deps: {
		projects: Pick<Projects, "gate">;
		/** Whether the owner deleted this computer's conversation of this id. */
		gone(device: string, session: string): boolean;
		activity: Pick<Activity, "add" | "lost">;
		collect(): MemoryTimelineSettings["collect"];
		devices: Pick<Devices, "active" | "seen">;
		tokens: Pick<TokenService, "isActive">;
	},
	body: unknown,
	device: DeviceRow,
	token: ApiTokenRow,
	reply: FastifyReply,
): FastifyReply {
	const request = MemoryActivityRequest.safeParse(body);
	if (!request.success)
		return reply
			.code(400)
			.header("cache-control", "no-store")
			.send({ error: "invalid" });
	const { localId, session, events } = request.data;
	deps.devices.seen(device.id);
	const gate = deps.projects.gate(device.id, localId);
	if (!gate.allowed)
		return reply.send({
			stop: true,
			answer: gate.answer,
		} satisfies MemoryActivityReply);
	// a computer that has not heard of the answer in force may hold what was noted while there was none: it asks first
	if ((request.data.yesAt ?? null) !== gate.yesAt)
		return reply
			.code(503)
			.header("cache-control", "no-store")
			.header("retry-after", "5")
			.send({ error: "later", retryAfter: 5 });
	if (!deps.devices.active(device.id) || !deps.tokens.isActive(token.id))
		return reply.code(403).send({ error: "forbidden" });
	if (request.data.dropped) deps.activity.lost(device.id, request.data.dropped);
	// deleted by the owner: nothing of it is taken again. To the computer neod has it, so it moves on.
	if (deps.gone(device.id, session))
		return reply.send({
			stored: 0,
			known: events.length,
		} satisfies MemoryActivityReply);
	// what is not collected counts as known: the computer drops it from what still waits
	const collect = deps.collect();
	const taken = events.filter((event) => collected(event, collect, device.id));
	const { stored, known } = deps.activity.add(
		{
			device: device.id,
			project: gate.projectId,
			session,
			full: gate.store === "keep",
		},
		taken,
	);
	return reply.send({
		stored,
		known: known + events.length - taken.length,
	} satisfies MemoryActivityReply);
}

/** `POST /api/memory/device/counts`: sums of folders answered No. It names no folder, so there is no answer to look up. */
export function receiveCounts(
	deps: {
		counts: Pick<Counts, "counting" | "add">;
		devices: Pick<Devices, "active" | "seen">;
		tokens: Pick<TokenService, "isActive">;
	},
	body: unknown,
	device: DeviceRow,
	token: ApiTokenRow,
	reply: FastifyReply,
): FastifyReply {
	const request = MemoryCountsRequest.safeParse(body);
	if (!request.success)
		return reply
			.code(400)
			.header("cache-control", "no-store")
			.send({ error: "invalid" });
	deps.devices.seen(device.id);
	if (!deps.counts.counting(device.id))
		return reply.send({ stop: true } satisfies MemoryCountsReply);
	if (!deps.devices.active(device.id) || !deps.tokens.isActive(token.id))
		return reply.code(403).send({ error: "forbidden" });
	deps.counts.add(device.id, request.data.batch, request.data.hours);
	return reply.send({ stored: true } satisfies MemoryCountsReply);
}

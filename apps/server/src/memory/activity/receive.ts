import { type MemoryActivityReply, MemoryActivityRequest } from "@neo/shared";
import type { FastifyReply } from "fastify";
import type { ApiTokenRow, TokenService } from "../../api-tokens/service.js";
import type { DeviceRow, Devices } from "../devices.js";
import type { Projects } from "../projects.js";
import type { Activity } from "./store.js";

// `POST /api/memory/device/activity`, behind the same guards as the conversations' routes. Nothing is stored without a Yes or
// "Only facts" for the folder; "Only facts" keeps numbers only. Nothing of a body is logged.

export function receiveActivity(
	deps: {
		projects: Pick<Projects, "activityGate">;
		activity: Pick<Activity, "add">;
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
	const gate = deps.projects.activityGate(device.id, localId);
	if (!gate.allowed)
		return reply.send({
			stop: true,
			answer: gate.answer,
		} satisfies MemoryActivityReply);
	if (!deps.devices.active(device.id) || !deps.tokens.isActive(token.id))
		return reply.code(403).send({ error: "forbidden" });
	return reply.send(
		deps.activity.add(
			{
				device: device.id,
				project: gate.projectId,
				session,
				full: gate.full,
			},
			events,
		) satisfies MemoryActivityReply,
	);
}

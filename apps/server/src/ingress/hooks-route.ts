import type { FastifyInstance } from "fastify";
import type { GitStacks } from "../git/service.js";

export const HOOK_BODY_LIMIT = 1024 * 1024;
const WINDOW_MS = 60_000;
const PER_HOOK = 30;
const OVERALL = 300;
const MAX_TRACKED = 2000;

/** Fixed-window counters: 30 per minute per hook id, 300 per minute for the whole route. */
export class HookRateLimit {
	private readonly perHook = new Map<
		string,
		{ start: number; count: number }
	>();
	private overall = { start: 0, count: 0 };

	constructor(private readonly clock: () => number) {}

	/** True when this call is allowed. */
	take(hookId: string): boolean {
		const now = this.clock();
		if (now - this.overall.start >= WINDOW_MS)
			this.overall = { start: now, count: 0 };
		if (this.overall.count >= OVERALL) return false;
		let entry = this.perHook.get(hookId);
		if (!entry || now - entry.start >= WINDOW_MS) {
			if (this.perHook.size >= MAX_TRACKED) this.perHook.clear();
			entry = { start: now, count: 0 };
			this.perHook.set(hookId, entry);
		}
		if (entry.count >= PER_HOOK) return false;
		entry.count += 1;
		this.overall.count += 1;
		return true;
	}
}

export interface HooksRouteDeps {
	hooks: Pick<GitStacks, "handleHook">;
	clock: () => number;
	/** `webhook.refused <reason>` in the audit log (throttled per address and reason by the caller). */
	audit: (reason: string, ip: string, target?: string) => void;
	clientIp: (request: {
		ip: string;
		headers: Record<string, unknown>;
	}) => string;
}

/**
 * `POST /hooks/git/:hookId`. This path is unauthenticated at the HTTP layer: the signature over the raw body, the
 * rate limits and one uniform refusal are the whole defence (D14).
 */
export function registerHooksRoute(
	app: FastifyInstance,
	deps: HooksRouteDeps,
): void {
	const limit = new HookRateLimit(deps.clock);
	app.post<{ Params: { hookId: string } }>(
		"/hooks/git/:hookId",
		{ bodyLimit: HOOK_BODY_LIMIT },
		async (request, reply) => {
			const ip = deps.clientIp(request);
			const hookId = request.params.hookId;
			if (hookId.length > 64 || !limit.take(hookId.slice(0, 64))) {
				deps.audit("rate-limit", ip);
				return reply.code(429).send({ error: "too many requests" });
			}
			const raw = Buffer.isBuffer(request.body)
				? request.body
				: Buffer.alloc(0);
			const answer = await deps.hooks.handleHook(hookId, request.headers, raw);
			if (answer.refused)
				deps.audit(answer.refused, ip, answer.hookId ?? undefined);
			return reply.code(answer.status).send(answer.body);
		},
	);
}

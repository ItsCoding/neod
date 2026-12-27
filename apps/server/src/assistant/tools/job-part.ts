import type { ToolCtx } from "../registry.js";

/** Tells the page which job a call of the Assistant begins to wait for; a call over MCP has nobody to tell. */
export function announceJob(ctx: ToolCtx, jobId: string): void {
	if (!ctx.callId) return;
	ctx.emit({
		type: "data-job",
		transient: true,
		data: { toolCallId: ctx.callId, jobId },
	});
}

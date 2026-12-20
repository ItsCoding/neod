import { z } from "zod";
import { SessionId } from "./terminal.js";

// What the owner sends to answer a Claude Code dialog from neo's chat view. The machine, the Claude session and the request's
// own content never come from the client: it names the neo terminal session and the id of a request neo showed it. Every field
// is capped; the server checks each answer again against the request it belongs to.

export const ClaudeApprovalsArmInput = z.object({
	id: SessionId,
	scope: z.enum(["all", "read-only"]).default("all"),
});
export type ClaudeApprovalsArmInput = z.infer<typeof ClaudeApprovalsArmInput>;

export const ClaudeApprovalAnswerInput = z.object({
	id: SessionId,
	request: z.string().regex(/^\d{1,12}-\d{1,10}-[0-9a-f]{12}$/),
	verdict: z.enum(["allow", "deny"]),
	message: z.string().max(500).optional(),
	alwaysIndex: z.number().int().min(0).max(15).optional(),
	answers: z
		.record(z.string().max(2_000), z.string().min(1).max(500))
		.refine((answers) => Object.keys(answers).length <= 8)
		.optional(),
	content: z
		.record(
			z.string().max(64),
			z.union([z.string().max(2_000), z.number(), z.boolean()]),
		)
		.refine((content) => Object.keys(content).length <= 32)
		.optional(),
	deviceId: z.string().uuid().optional(),
	deviceLabel: z.string().max(60).optional(),
});
export type ClaudeApprovalAnswerInput = z.infer<
	typeof ClaudeApprovalAnswerInput
>;

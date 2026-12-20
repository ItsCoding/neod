import { writeAudit } from "../../auth/audit.js";
import type { Db } from "../../db/open.js";
import type { InboxKey, SendView } from "./inbox.js";

// The audit of what a send became: ids, kinds, a command name that passed the name pattern and an outcome enum,
// never the prompt, the arguments or the command's output. The facts of the send itself (kind, command, length) come from the
// sender; who sent it comes from the request that queued it.

/** What the request that queued a message leaves with it, to write the settled row later (outside any request). */
export interface SendContext {
	actor: string | undefined;
	ip: string;
	/** The neo terminal session id the message was sent for. */
	terminalId: string;
	/** `host` or the machine's name. */
	machine: string;
}

export function writeSettledAudit(
	db: Db,
	now: number,
	key: InboxKey,
	view: SendView,
	audit: Record<string, unknown>,
): void {
	const context = audit as Partial<SendContext> & {
		kind?: unknown;
		command?: unknown;
	};
	writeAudit(db, now, {
		actor: context.actor,
		action: "claude.send.settled",
		target: context.terminalId,
		ip: context.ip,
		detail: {
			machine: context.machine ?? key.target,
			claudeSession: key.claudeSession,
			kind: view.kind,
			source: view.source,
			...(typeof context.command === "string"
				? { command: context.command }
				: {}),
			sendId: view.id,
			outcome: view.state,
			...(view.refusedFor ? { refusedFor: view.refusedFor } : {}),
			// the enum of why it did not go in (a message that settles has no held reason left)
			...(view.refusedFor ? { reason: view.refusedFor } : {}),
			...(view.pasted ? { pasted: true } : {}),
		},
	});
}

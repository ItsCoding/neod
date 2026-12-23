import type { Db } from "../db/open.js";
import { audit } from "../db/schema.js";

const MAX_ACTION = 300;
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping control characters is the point
const CONTROL = /[\u0000-\u001f\u007f]+/g;

export interface AuditEntry {
	actor?: string;
	action: string;
	target?: string;
	ip?: string;
	/** Machine-readable extras (the `detail` column). Names and ids only, like every other field. */
	detail?: Record<string, unknown>;
	/** The other box the action was about (the `box` column; absent or "local": this server). */
	box?: string;
}

/**
 * Appends one row: who did what. Callers pass names and ids only, never a password, token or cookie.
 * Control characters become a space and the action is cut at 300 characters, so one row is one line.
 */
export function writeAudit(db: Db, now: number, entry: AuditEntry): void {
	const action = entry.action
		.replace(CONTROL, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, MAX_ACTION);
	if (action === "") throw new Error("an audit entry needs an action");
	db.insert(audit)
		.values({
			ts: now,
			actor: entry.actor ?? null,
			action,
			target: entry.target ?? null,
			ip: entry.ip ?? null,
			detail: entry.detail ?? null,
			...(entry.box && entry.box !== "local" ? { box: entry.box } : {}),
		})
		.run();
}

/** The part of a request context that says who acts. */
export interface AuditContext {
	session: { ownerId: string } | null;
	/** Set on the context a tool of the Assistant calls the routers with (never on a request of the panel). */
	assistant?: { chatId: string };
	/** Set only on the context an API token call makes (`api-tokens/session.ts`): the rows say `token:<name>`. */
	apiToken?: { id: string; name: string };
}

/**
 * Who a router audits as, to spread into the entry: the owner for the panel, `token:<name>` with the token id (in `detail`) for a call
 * an API token made, and `assistant` with the chat id (in `detail`) for a call a tool made in-process (spec 3, 7). Every router row of
 * the owner's acts is written through this. Names and ids only: never the token.
 */
export function auditActor(ctx: AuditContext): {
	actor: string | undefined;
	detail?: { chatId: string } | { tokenId: string };
} {
	if (ctx.apiToken)
		return {
			actor: `token:${ctx.apiToken.name}`,
			detail: { tokenId: ctx.apiToken.id },
		};
	if (ctx.assistant)
		return { actor: "assistant", detail: { chatId: ctx.assistant.chatId } };
	return { actor: ctx.session?.ownerId };
}

/** The same actor as a plain name, for the services that take `{ actor, ip }` or an owner id and write their own rows. */
export function actorName(ctx: AuditContext): string {
	return auditActor(ctx).actor ?? "unknown";
}

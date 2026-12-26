import type { AttentionItem } from "@neo/shared";
import type { TokenService } from "./service.js";

// Home's notices for API tokens (spec 4.7): one from 7 days before a token expires, and one while it is expired and not revoked.
// Attention items have no dismiss; revoking the token clears its item. A token without a lifetime never has one. A computer's
// token for Memory is not managed on that page and has none.

const DAY_MS = 86_400_000;
const WARN_BEFORE_MS = 7 * DAY_MS;
const HREF = "/settings/keys#api-tokens";

/** The host's local date (YYYY-MM-DD): a token that expires late in the evening is not announced a day late or early. */
const dateOf = (at: number): string => {
	const d = new Date(at);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

/** The attention items for the tokens at `now`, by token name. */
export function tokenAttention(
	tokens: Pick<TokenService, "list">,
	now: number,
): AttentionItem[] {
	const out: AttentionItem[] = [];
	const rows = tokens
		.list()
		.filter(
			(t) =>
				t.kind !== "memory-device" &&
				t.revokedAt === null &&
				t.expiresAt !== null,
		)
		.sort((a, b) => a.name.localeCompare(b.name));
	for (const token of rows) {
		const expiresAt = token.expiresAt as number;
		if (expiresAt <= now)
			out.push({
				id: `api-token-expired:${token.id}`,
				level: "warn",
				title: `API token ${token.name} has expired`,
				detail:
					"Claude Code can no longer use it. Make a new token, or revoke this one to clear this notice.",
				href: HREF,
			});
		else if (expiresAt - now <= WARN_BEFORE_MS)
			out.push({
				id: `api-token-expiring:${token.id}`,
				level: "warn",
				title: `API token ${token.name} expires on ${dateOf(expiresAt)}`,
				detail:
					"Make a new token before then, and revoke this one when the new one works.",
				href: HREF,
			});
	}
	return out;
}

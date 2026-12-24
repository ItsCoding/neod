import type { AttentionItem, GatewayRoute } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stack } from "../db/schema.js";
import { stackHref } from "../stacks/attention.js";
import { clientOf } from "./clients.js";
import { identityHeld } from "./settings.js";

/** The overview: the apps that are to be told who signed in and are held back. */
export function appLoginAttention(
	db: Db,
	routes: readonly GatewayRoute[],
): AttentionItem[] {
	const items: AttentionItem[] = [];
	for (const route of routes) {
		if (route.auth !== "login") continue;
		const client = clientOf(db, route.owner);
		const held = client && identityHeld(db, route.owner, client);
		if (!held) continue;
		const name =
			route.owner.kind === "stack"
				? db.select().from(stack).where(eq(stack.id, route.owner.id)).get()
						?.name
				: undefined;
		items.push({
			id: `app-login-held:${route.id}`,
			level: "warn",
			title: `${route.label}: the app is not opened after the sign-in`,
			detail:
				held.reason === "direct-port"
					? `It is to be told who signed in, but it has a direct port (${held.ports.join(", ")}). Remove the port, or stop telling the app (network.gateway.route.set).`
					: "It is to be told who signed in, but neod cannot see its ports and nobody has confirmed them. Confirm them, or stop telling the app (network.gateway.route.set).",
			href: name ? stackHref(name, "publishing") : null,
		});
	}
	return items;
}

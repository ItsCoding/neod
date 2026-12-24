import type { AttentionItem, GatewayRoute } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stack } from "../db/schema.js";
import { stackHref } from "../stacks/attention.js";
import { clientOf } from "./clients.js";
import { identityHeld } from "./settings.js";

/**
 * The overview: the apps that are to be told who signed in and are held back, that the pass cannot be signed
 * (`passUsable`, `PassKeys.usable`), and the addresses nobody is named at because the gateway did not load a change
 * (`notLoaded`, given while the last apply failed).
 */
export function appLoginAttention(
	db: Db,
	routes: readonly GatewayRoute[],
	passUsable = true,
	notLoaded?: (route: GatewayRoute) => boolean,
): AttentionItem[] {
	const items: AttentionItem[] = [];
	const told = (route: GatewayRoute) =>
		route.auth === "login" &&
		clientOf(db, route.owner)?.policy.tellApp === true;
	if (!passUsable && routes.some(told))
		items.push({
			id: "app-login-pass",
			level: "warn",
			title: "Apps are told who signed in without the signed pass",
			detail:
				"neod cannot open the key that signs it. If secret.key is missing, on the server: sudo neo secrets recover, then sudo systemctl restart neo. Make a new key only if this notice stays: sudo neo app-login rotate-key --now.",
			href: null,
		});
	for (const route of notLoaded
		? routes.filter((r) => told(r) && notLoaded(r))
		: [])
		items.push({
			id: `app-login-not-loaded:${route.id}`,
			level: "warn",
			title: `${route.label}: the app is not opened after the sign-in`,
			detail:
				"A change to this address is saved, but the gateway could not load it. neod does not tell the app who signed in until it has. Look at the gateway in Settings > Network.",
			href: null,
		});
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

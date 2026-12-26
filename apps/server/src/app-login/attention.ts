import {
	AccessPolicy,
	type AttentionItem,
	DEFAULT_DESKTOP_PREFS,
	type GatewayRoute,
	type Regional,
	utcTime,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPerson, publicHostname, stack } from "../db/schema.js";
import { stackHref } from "../stacks/attention.js";
import { clientOf } from "./clients.js";
import type { OidcClients } from "./public/clients.js";
import { heldOf, stateOfRow } from "./public-tell.js";
import { identityHeld } from "./settings.js";

/** The stacks' and machines' names behind Cloudflare Access that neod is asked about: held, or not checkable. */
function publicItems(db: Db, unreadable: readonly string[]): AttentionItem[] {
	return db
		.select()
		.from(publicHostname)
		.where(eq(publicHostname.enabled, true))
		.all()
		.flatMap((row): AttentionItem[] => {
			if (row.kind !== "stack" && row.kind !== "machine") return [];
			const state = stateOfRow(db, row);
			if (state.mode !== "access") return [];
			const name = row.stackId
				? db.select().from(stack).where(eq(stack.id, row.stackId)).get()?.name
				: undefined;
			const items: AttentionItem[] = [];
			const held = state.tellApp ? heldOf(db, state) : null;
			if (held)
				items.push({
					id: `app-login-public-held:${row.id}`,
					level: "warn",
					title: `${row.hostname}: the app is not opened at this public address`,
					detail:
						held.reason === "direct-port"
							? `It is to be told who signed in, but it has a direct port (${held.ports.join(", ")}). Remove the port, or stop telling the app: sudo neo app-login public ${row.hostname} tell off.`
							: `It is to be told who signed in, but nobody has confirmed that only neod reaches it. Confirm it (sudo neo app-login public ${row.hostname} tell on --nothing-else-reaches-it), or stop telling the app (tell off).`,
					href: name ? stackHref(name, "publishing") : null,
				});
			if (unreadable.includes(row.id))
				items.push({
					id: `app-login-public-unread:${row.id}`,
					level: "warn",
					title: `${row.hostname}: neod cannot check Cloudflare's sign-in`,
					detail:
						"neod does not have what it needs from Cloudflare to check a visitor of this address, so it refuses every one. Look at the token and the team in Settings > Cloudflare and at who may open the name in its Publishing tab. A read that failed is tried again by itself.",
					href: "/settings/cloudflare",
				});
			return items;
		});
}

/** Whether neod is asked about any public name: one of a stack or a machine behind Cloudflare Access. */
const checkedPublicName = (db: Db): boolean =>
	db
		.select()
		.from(publicHostname)
		.where(eq(publicHostname.enabled, true))
		.all()
		.some((row) => {
			const access = AccessPolicy.safeParse(row.access);
			return (
				(row.kind === "stack" || row.kind === "machine") &&
				access.success &&
				access.data.mode === "access"
			);
		});

/**
 * The overview: the apps that are to be told who signed in and are held back, that the pass cannot be signed
 * (`passUsable`, `PassKeys.usable`), that the gateway did not load its configuration (`gatewayFailed`), which keeps
 * addresses with sign-in closed where something about them changed, and the public addresses neod cannot check
 * (`unreadable`, their row ids).
 */
export function appLoginAttention(
	db: Db,
	routes: readonly GatewayRoute[],
	passUsable = true,
	gatewayFailed = false,
	unreadable: readonly string[] = [],
): AttentionItem[] {
	const items: AttentionItem[] = publicItems(db, unreadable);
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
	if (
		gatewayFailed &&
		(routes.some((r) => r.auth === "login") || checkedPublicName(db))
	)
		items.push({
			id: "app-login-gateway",
			level: "warn",
			title: "The gateway did not load its configuration",
			detail:
				"The gateway goes on as it last loaded: what was open stays open, also where you have narrowed who may reach it. Where an address already asked for sign-in, or a public name is behind Cloudflare Access, and where it leads has changed, nobody gets in there until it has loaded. neod tries again every minute. Look at the gateway in Settings > Names & DNS.",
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
					? `It is to be told who signed in, but it has a direct port (${held.ports.join(", ")}). Remove the port, or stop telling the app under Sign-in.`
					: "It is to be told who signed in, but neod cannot see its ports and nobody has confirmed them. Confirm them, or stop telling the app under Sign-in.",
			href: name ? stackHref(name, "publishing") : null,
		});
	}
	return items;
}

/** This many refused sign-ins from outside within an hour are told to the owner. */
const MANY_REFUSED = 20;
const HOUR_MS = 3_600_000;

/** Counts refused sign-ins from outside, in memory: only the last ones are kept, so a flood of them costs nothing. */
export function createRefusalCount(clock: () => number) {
	const at: number[] = [];
	return {
		note: (): void => {
			at.push(clock());
			if (at.length > MANY_REFUSED) at.shift();
		},
		many: (): boolean =>
			at.length === MANY_REFUSED && clock() - (at[0] as number) < HOUR_MS,
	};
}

/**
 * The overview, for the sign-in from outside: an app that nobody may sign in to, apps without a key to sign their tokens,
 * and many refused sign-ins.
 */
export function signInAttention(
	db: Db,
	deps: {
		clients: Pick<OidcClients, "list" | "mayUse">;
		keysUsable: () => boolean;
		manyRefused: () => boolean;
	},
): AttentionItem[] {
	const apps = deps.clients.list();
	const people = db.select({ id: appPerson.id }).from(appPerson).all();
	const items: AttentionItem[] = apps
		.filter((a) => !people.some((p) => deps.clients.mayUse(p.id, a.id)))
		.map((a) => ({
			id: `app-login-signin-unused:${a.id}`,
			level: "warn",
			title: `${a.name}: nobody may sign in to it from outside`,
			detail:
				"Give it to a guest (sudo neo app-login provider client give), or set your own e-mail address (sudo neo app-login owner --email <address>). Remove the app if you no longer use it.",
			href: null,
		}));
	if (apps.length > 0 && !deps.keysUsable())
		items.push({
			id: "app-login-signin-key",
			level: "warn",
			title: "Nobody can sign in from outside: no usable signing key",
			detail:
				"neod cannot open the key that signs the tokens. If secret.key is missing, on the server: sudo neo secrets recover, then sudo systemctl restart neo. Make a new key only if this notice stays: sudo neo app-login provider rotate-key --now.",
			href: null,
		});
	if (deps.manyRefused())
		items.push({
			id: "app-login-signin-refused",
			level: "warn",
			title: "Many sign-ins from outside were refused in the last hour",
			detail:
				"Somebody may be trying the sign-in at its public name. A refused try signs nobody in. See the apps and who may use them: sudo neo app-login provider client list.",
			href: null,
		});
	return items;
}

/** The running leaves of the Assistant: that it may change something somewhere is in sight while it may. */
export function assistantAttention(
	leaves: ReadonlyArray<{ id: string; name: string; expiresAt: number }>,
	regional: Regional = DEFAULT_DESKTOP_PREFS.regional,
): AttentionItem[] {
	return leaves.map((leave) => ({
		id: `app-login-assistant:${leave.id}`,
		level: "warn",
		title: `The Assistant may change things in ${leave.name} until ${utcTime(leave.expiresAt, regional)} UTC`,
		detail:
			"You allowed it. End it early, or see what it asked, under Access to apps.",
		href: "/assistant/apps",
	}));
}

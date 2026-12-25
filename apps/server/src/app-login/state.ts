import type { IncomingHttpHeaders } from "node:http";
import {
	type GatewayNames,
	type GatewayRoute,
	internalHost,
	LOGIN_LABEL,
	type Network,
	panelHost,
} from "@neo/shared";
import { and, eq, ne } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import {
	appAssistantAccess,
	appPasskey,
	appPerson,
	appSession,
	session,
} from "../db/schema.js";
import type { ServiceGrants } from "../desktop/grants.js";
import { createRefusalAudit } from "../terminal/ws.js";
import { clientOf, type LoginClient } from "./clients.js";
import { Codes } from "./codes.js";
import { createGuestPasskeys } from "./guest-passkeys.js";
import { createGuestSessions } from "./guest-sessions.js";
import { createGuests } from "./guests.js";
import type { PassKeys } from "./keys.js";
import { Pending } from "./pending.js";

// What the three doors of a sign-in share: the pending sign-ins, the codes, and the few questions they ask the database.
//
// The way: an app's host (`/check`) -> the sign-in host `/start` (or `/continue`) -> the panel `/app-login/confirm`, where
// the owner's session is looked for -> the sign-in host `/back` -> the app's host `/.well-known/neo-login/callback`, which
// sets the grant. Each step back is bound to the browser that started it, by a secret in a `__Host-` cookie of that host.

export interface AppLoginDeps {
	db: Db;
	clock: () => number;
	routes: () => GatewayRoute[];
	names: () => GatewayNames | null;
	grants: ServiceGrants;
	/** Whether a session of the panel is still good (`Auth.isActive`). */
	isLive: (sessionId: string) => boolean;
	/** The panel session of a `Cookie` header on this network (`Auth.validate`). */
	session: (
		cookie: string,
		network: Network,
	) => { id: string; tokenId?: string } | null;
	/** The network a request that came through Caddy was made from. */
	network: (headers: IncomingHttpHeaders, ip: string | undefined) => Network;
	/** The keys that sign the pass an app is told who signed in with. */
	passKeys: PassKeys;
	/** The running version, for the link to its source on the pages. */
	version?: string;
	/** The picture neod holds of an app, without waiting for one. */
	pictureOf?: (route: GatewayRoute) => { bytes: Buffer; mime: string } | null;
}

/** A sign-in that an app's host started; its id is the `state` of the way. */
export interface AppSignIn {
	host: string;
	routeId: string;
	clientId: string;
	/** Path and query on the app's host where it ends. */
	returnTo: string;
	rounds: number;
	/** The browser had a grant for another network: the sign-in host says so before it goes on. */
	moved: boolean;
}

export interface HopCode {
	hop: string;
	/** The owner's session at the panel. */
	sessionId: string;
	network: Network;
}

/** Who a code for an app was made for, and the sign-in it hangs on. */
export type Who =
	| { holder: "owner"; sessionId: string }
	| { holder: "guest"; sessionId: string; personId: string };

export interface AppCode {
	state: string;
	network: Network;
	who: Who;
}

export type AppLoginState = ReturnType<typeof createState>;

export function createState(deps: AppLoginDeps) {
	const { db, clock } = deps;
	const refused = createRefusalAudit(db, clock, "app-login");
	const written = new Map<string, number>();
	/** Whether a line under `key` is due: at most one a minute. */
	const due = (key: string): boolean => {
		const now = clock();
		const last = written.get(key);
		if (last !== undefined && now - last < 60_000) return false;
		if (written.size >= 1000) written.clear();
		written.set(key, now);
		return true;
	};

	const zoneHost = (label: string): string | null => {
		const names = deps.names();
		return names ? internalHost(label, names) : null;
	};

	/** The address with `login` at this host, with its route and rules; `client` null: it has no rules, and stays closed. */
	const addressAt = (
		host: string,
	): { route: GatewayRoute; client: LoginClient | null } | null => {
		const route = deps
			.routes()
			.find((r) => r.auth === "login" && zoneHost(r.label) === host);
		return route ? { route, client: clientOf(db, route.owner) } : null;
	};

	return {
		...deps,
		/** The sign-ins of guests; the owner's are the panel's and are asked through `isLive` and `session`. */
		guestSessions: createGuestSessions(db, clock),
		/** For the invitation a guest opens and for "sign out everywhere"; the owner manages guests elsewhere. */
		guests: createGuests(db, clock),
		guestPasskeys: createGuestPasskeys(db, {
			now: clock,
			rpId: () => deps.names()?.base ?? null,
			origin: () => {
				const host = zoneHost(LOGIN_LABEL);
				return host ? `https://${host}` : null;
			},
		}),
		/** Whether some guest could use the passkey button; without one the pages are as they were without guests. */
		anyGuestPasskey: (): boolean =>
			db
				.select({ id: appPasskey.id })
				.from(appPasskey)
				.innerJoin(
					appPerson,
					and(
						eq(appPerson.id, appPasskey.personId),
						eq(appPerson.kind, "guest"),
						ne(appPerson.state, "removed"),
					),
				)
				.limit(1)
				.get() !== undefined,
		appSignIns: new Pending<AppSignIn>(clock),
		/** The id of the app's sign-in that a hop belongs to. */
		hops: new Pending<{ state: string }>(clock),
		hopCodes: new Codes<HopCode>(clock),
		appCodes: new Codes<AppCode>(clock),
		addressAt,
		loginHost: () => zoneHost(LOGIN_LABEL),
		panelHost: () => {
			const names = deps.names();
			return names ? panelHost(names) : null;
		},
		/** The address of a sign-in under way, when it still asks for sign-in under the same rules. */
		stillThere(signIn: AppSignIn) {
			const found = addressAt(signIn.host);
			return found?.client?.id === signIn.clientId &&
				found.route.id === signIn.routeId
				? { route: found.route, client: found.client }
				: null;
		},
		/** Whether the owner confirmed the Assistant's leave with a passkey. */
		assistantProven: (accessId: string): boolean =>
			db
				.select({ passkey: appAssistantAccess.passkey })
				.from(appAssistantAccess)
				.where(eq(appAssistantAccess.id, accessId))
				.get()?.passkey === true,
		passkeyProven: (sessionId: string): boolean =>
			db
				.select({ at: session.passkeyAt })
				.from(session)
				.where(eq(session.id, sessionId))
				.get()?.at != null,
		/** The person who signs in from the panel: the one owner. */
		ownerPerson: (): string | null =>
			db
				.select({ id: appPerson.id })
				.from(appPerson)
				.where(eq(appPerson.kind, "owner"))
				.get()?.id ?? null,
		ownerIsActive: (): boolean =>
			db
				.select({ state: appPerson.state })
				.from(appPerson)
				.where(eq(appPerson.kind, "owner"))
				.get()?.state === "active",
		guestSessionEnds: (sessionId: string): number | null =>
			db
				.select({ at: appSession.expiresAt })
				.from(appSession)
				.where(eq(appSession.id, sessionId))
				.get()?.at ?? null,
		sessionEnds: (sessionId: string): number | null =>
			db
				.select({ at: session.expiresAt })
				.from(session)
				.where(eq(session.id, sessionId))
				.get()?.at ?? null,
		/** A line with the reason and the address's id, at most one per reason and client address a minute. */
		refuse(reason: string, ip: string, clientId?: string): void {
			refused(reason, ip, clientId);
		},
		signedIn(clientId: string, ip: string): void {
			if (!due(`${clientId}|${ip}`)) return;
			writeAudit(db, clock(), {
				action: "app-login.signed-in",
				target: clientId,
				ip,
			});
		},
		/**
		 * The app was opened without the pass. The request is let through, so this is no refusal, and it never throws: whether
		 * the line can be written changes nothing for the visitor.
		 */
		passMissing(clientId: string, ip: string): void {
			if (!due(`pass|${clientId}`)) return;
			try {
				writeAudit(db, clock(), {
					action: "app-login.pass-missing",
					target: clientId,
					ip,
				});
			} catch {
				// a full disk or a locked database: the app opens all the same
			}
		},
	};
}

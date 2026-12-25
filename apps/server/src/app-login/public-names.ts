import type { GatewayRoute, RouteOwner } from "@neo/shared";
import { and, eq, inArray } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPublic, publicHostname, stackExposure } from "../db/schema.js";
import { clientOf } from "./clients.js";

// What neod keeps about a public name behind Cloudflare Access (table `app_public`), and the audience of the Access
// application in front of it. A name without a row is one nothing was ever set for.

/** After a failed read of an application's audience, none is tried again for this long. */
export const AUD_RETRY_MS = 60_000;

export interface PublicName {
	tellApp: boolean;
	confirmedTarget: string | null;
	passAudience: string | null;
}

export function publicName(db: Db, hostnameId: string): PublicName {
	const row = db
		.select()
		.from(appPublic)
		.where(eq(appPublic.hostnameId, hostnameId))
		.get();
	return {
		tellApp: row?.tellApp ?? false,
		confirmedTarget: row?.confirmedTarget ?? null,
		passAudience: row?.passAudience ?? null,
	};
}

/** What a public name leads to (a row of `public_hostname`). */
export interface PublicTarget {
	id: string;
	kind: string;
	stackId: string | null;
	machineId: string | null;
	service: string | null;
	port: number | null;
}

/** The place the owner confirms nothing else reaches; another machine, service or port is not confirmed any more. */
export const targetOf = (name: PublicTarget): string =>
	name.kind === "machine"
		? `machine:${name.machineId}:${name.port}`
		: `stack:${name.stackId}:${name.service}:${name.port}`;

/** Takes the owner's word back for every public name of a stack: something new reaches it (a direct port). */
export function forgetPublicPortsWord(db: Db, stackId: string): void {
	db.update(appPublic)
		.set({ confirmedTarget: null })
		.where(
			inArray(
				appPublic.hostnameId,
				db
					.select({ id: publicHostname.id })
					.from(publicHostname)
					.where(eq(publicHostname.stackId, stackId)),
			),
		)
		.run();
}

/**
 * The id the passes of a public name are made for: that of the address at home that asks for sign-in and leads to the
 * same service and port (machine: the same port), so that an app takes both as itself. With no such address, the name's
 * own. Null: the name never told anything.
 */
export function publicAudience(
	db: Db,
	routes: readonly GatewayRoute[],
	name: PublicTarget,
): string | null {
	const owners: RouteOwner[] =
		name.kind === "stack"
			? db
					.select({ id: stackExposure.id })
					.from(stackExposure)
					.where(
						and(
							eq(stackExposure.stackId, name.stackId ?? ""),
							eq(stackExposure.auth, "login"),
							eq(stackExposure.service, name.service ?? ""),
							eq(stackExposure.port, name.port ?? 0),
						),
					)
					.all()
					.map((e) => ({
						kind: "stack",
						id: name.stackId ?? "",
						slot: e.id,
					}))
			: routes
					.filter(
						(r) =>
							r.auth === "login" &&
							r.owner.kind === "machine" &&
							r.owner.uuid === name.machineId &&
							"port" in r.upstream &&
							r.upstream.port === name.port,
					)
					.map((r) => r.owner);
	for (const owner of owners) {
		const home = clientOf(db, owner);
		if (home) return home.id;
	}
	return publicName(db, name.id).passAudience;
}

/** The id a public name's route is built for: that of its passes, or the name's own row where it never had one. */
export const publicRouteId = (
	db: Db,
	routes: readonly GatewayRoute[],
	name: PublicTarget,
): string => publicAudience(db, routes, name) ?? name.id;

/** The same for the name at this host, for the configuration that is being written. */
export function publicRouteIdAt(
	db: Db,
	routes: readonly GatewayRoute[],
	host: string,
): string {
	const row = db
		.select()
		.from(publicHostname)
		.where(
			and(eq(publicHostname.hostname, host), eq(publicHostname.enabled, true)),
		)
		.get();
	return row ? publicRouteId(db, routes, row) : "";
}

export interface AccessAudiencesOptions {
	db: Db;
	clock: () => number;
	/** Asks Cloudflare for the audience of an application. */
	read(appId: string): Promise<string>;
	onError(error: unknown): void;
}

/**
 * The audience of a name's application, read when it is first asked for and then kept: names that exist when the feature
 * is switched on work at their first request. It counts only for the application it was read from, so an application that
 * was made again is read again. Null: not known, and the request is to be refused.
 */
export function createAccessAudiences(o: AccessAudiencesOptions) {
	const reading = new Map<string, Promise<string | null>>();
	const failed = new Map<string, { appId: string; at: number }>();

	const kept = (hostnameId: string, appId: string): string | null => {
		const row = o.db
			.select()
			.from(appPublic)
			.where(eq(appPublic.hostnameId, hostnameId))
			.get();
		return row?.accessAppId === appId ? row.accessAud : null;
	};

	async function read(
		hostnameId: string,
		appId: string,
	): Promise<string | null> {
		try {
			const aud = await o.read(appId);
			if (!aud) throw new Error("the Access application has no audience");
			const change = { accessAppId: appId, accessAud: aud };
			o.db
				.insert(appPublic)
				.values({ hostnameId, ...change })
				.onConflictDoUpdate({ target: appPublic.hostnameId, set: change })
				.run();
			failed.delete(hostnameId);
			return aud;
		} catch (error) {
			failed.set(hostnameId, { appId, at: o.clock() });
			o.onError(error);
			return null;
		}
	}

	const audienceOf = (
		hostnameId: string,
		appId: string,
	): Promise<string | null> => {
		const known = kept(hostnameId, appId);
		if (known) return Promise.resolve(known);
		const last = failed.get(hostnameId);
		if (last?.appId === appId && o.clock() - last.at < AUD_RETRY_MS)
			return Promise.resolve(null);
		const key = `${hostnameId} ${appId}`;
		let running = reading.get(key);
		if (!running) {
			running = read(hostnameId, appId).finally(() => reading.delete(key));
			reading.set(key, running);
		}
		return running;
	};
	/** `failing`: the names whose last read failed, by row id. `kept`: what was read for this application before. */
	return Object.assign(audienceOf, {
		failing: () => [...failed.keys()],
		kept,
	});
}

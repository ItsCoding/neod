import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPublic } from "../db/schema.js";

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

	return (hostnameId: string, appId: string): Promise<string | null> => {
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
}

import {
	type FeatureId,
	LOGIN_LABEL,
	PersonShortName,
	type RouteOwner,
} from "@neo/shared";
import { and, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { appPerson, stack } from "../db/schema.js";
import { labelHolders, reserveLabel } from "../gateway/routes.js";

// What `app-login` needs settled when neod starts.

const describe = (db: Db, owner: RouteOwner): string => {
	switch (owner.kind) {
		case "stack": {
			const row = db
				.select({ name: stack.name })
				.from(stack)
				.where(eq(stack.id, owner.id))
				.get();
			return `the stack ${row?.name ?? owner.id}`;
		}
		case "machine":
			return "a machine's web address";
		case "app":
			return "an app you added to the desktop";
		default:
			return "another app";
	}
};

/** Sign-in from outside is part of signing in to apps: without that it is off too. */
function withoutOrphans(found: {
	features: FeatureId[];
	warning: string | null;
}): { features: FeatureId[]; warning: string | null } {
	const { features, warning } = found;
	if (
		!features.includes("app-login.provider") ||
		features.includes("app-login")
	)
		return found;
	const said =
		"Sign-in for apps from outside (app-login.provider) stays off: it needs app-login in NEO_FEATURES, and that switched on.";
	return {
		features: features.filter((f) => f !== "app-login.provider"),
		warning: warning ? `${warning} ${said}` : said,
	};
}

/**
 * The features of this run. `app-login` stays off while an app holds the name of the sign-in host, `login.<zone>`; nothing is
 * renamed, and `warning` says who holds it. While the feature is on, no new address can take that name.
 */
function withLoginName(
	db: Db,
	features: FeatureId[],
): { features: FeatureId[]; warning: string | null } {
	if (!features.includes("app-login")) return { features, warning: null };
	const [holder] = labelHolders(db, LOGIN_LABEL);
	if (!holder) {
		reserveLabel(db, LOGIN_LABEL);
		return { features, warning: null };
	}
	return {
		features: features.filter((f) => f !== "app-login"),
		warning: `Signing in to apps with neod stays off: the name "${LOGIN_LABEL}" is already used by ${describe(db, holder.owner)}. Give that address another name and restart neod.`,
	};
}

export const featuresWithAppLogin = (
	db: Db,
	features: FeatureId[],
): { features: FeatureId[]; warning: string | null } =>
	withoutOrphans(withLoginName(db, features));

/**
 * The owner's short name, the account apps see, is the install's login user (`NEO_LOGIN_USER`), set once: apps keep their
 * accounts by it. Without a usable one, or while a guest holds it, it stays `owner`.
 */
export function nameOwnerPerson(
	db: Db,
	loginUser: string | undefined,
	now: number,
): void {
	const name = PersonShortName.safeParse(loginUser);
	if (!name.success) return;
	const taken = db
		.select({ id: appPerson.id })
		.from(appPerson)
		.where(
			and(
				ne(appPerson.kind, "owner"),
				sql`${appPerson.shortName} = ${name.data} COLLATE NOCASE`,
			),
		)
		.get();
	if (taken) return;
	db.update(appPerson)
		.set({ shortName: name.data, updatedAt: now })
		.where(and(eq(appPerson.kind, "owner"), eq(appPerson.updatedAt, 0)))
		.run();
}

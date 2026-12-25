import {
	DEFAULT_LOGIN_POLICY,
	type GatewayRoute,
	NeoError,
	openings,
	type Reach,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { publicHostname, stackExposure } from "../db/schema.js";
import {
	type AllowOpening,
	askedOnce,
	assertOpeningAllowed,
} from "../gateway/routes.js";
import { publicName } from "./public-names.js";
import {
	endTelling,
	publicPlace,
	type Told,
	toldAt,
	toldSentence,
} from "./told.js";

// What may stand beside what, between the public names of an app and its sign-in with neod. "The same app": the same
// service of a stack, or the same machine. A name that tells the app who signed in holds to it by port.

/** A public name as it is, or as a change would leave it. */
export interface PublicState {
	/** Null: not added yet. */
	id: string | null;
	kind: "stack" | "machine";
	stackId: string | null;
	machineId: string | null;
	service: string | null;
	port: number | null;
	hostname: string;
	mode: "public" | "access";
	enabled: boolean;
	tellApp: boolean;
	/** The pinned address of a machine's name, where it is known: a custom app's address may lead there too. */
	host?: string | null;
}

const SIGN_IN: Reach = { auth: "login", policy: DEFAULT_LOGIN_POLICY };

/** Whether this name lets in more than the sign-in does: anyone, without one. */
const opens = (name: PublicState) =>
	openings(SIGN_IN, {
		auth: name.mode === "public" && name.enabled ? "none" : "login",
		policy: null,
	}).length > 0;

/** The label of an address at home of the same app that asks for sign-in with neod; null: none does. */
function signInBeside(
	db: Db,
	routes: readonly GatewayRoute[],
	name: PublicState,
): string | null {
	if (name.kind === "stack")
		return (
			db
				.select({ label: stackExposure.label })
				.from(stackExposure)
				.where(
					and(
						eq(stackExposure.stackId, name.stackId ?? ""),
						eq(stackExposure.service, name.service ?? ""),
						eq(stackExposure.auth, "login"),
					),
				)
				.get()?.label ?? null
		);
	return (
		routes.find(
			(r) =>
				r.auth === "login" &&
				((r.owner.kind === "machine" && r.owner.uuid === name.machineId) ||
					(r.owner.kind === "app" &&
						sameHost(r.upstream, name.host, name.port))),
		)?.label ?? null
	);
}

const sameHost = (
	upstream: GatewayRoute["upstream"] | undefined,
	host: string | null | undefined,
	port: number | null,
) =>
	upstream !== undefined &&
	"host" in upstream &&
	upstream.host === host &&
	upstream.port === port;

/** The enabled public names of the same app, without `name` itself. */
function others(db: Db, name: PublicState) {
	return db
		.select()
		.from(publicHostname)
		.where(eq(publicHostname.enabled, true))
		.all()
		.filter(
			(row) =>
				row.id !== name.id &&
				row.kind === name.kind &&
				(name.kind === "stack"
					? row.stackId === name.stackId && row.service === name.service
					: row.machineId === name.machineId),
		);
}

const modeOf = (access: unknown): "public" | "access" =>
	(access as { mode?: unknown } | null)?.mode === "public"
		? "public"
		: "access";

/** What the name leads to, as far as the app behind it goes: the same service or machine, and the port. */
const placeOf = (name: PublicState) =>
	name.kind === "stack"
		? `stack:${name.stackId}:${name.service}:${name.port}`
		: `machine:${name.machineId}:${name.port}`;

/**
 * An app that is told who signed in may take a request without a name for its owner's. So what takes the told name away
 * from it, or puts a name beside it at which it is told nobody, needs the owner's step, as switching "Tell the app" off
 * does: removing the told name or pointing it elsewhere, and adding, switching on or pointing here a name that is not told.
 */
function assertStaysNamed(
	db: Db,
	routes: readonly GatewayRoute[],
	after: PublicState | null,
	before: PublicState | null,
	allow: AllowOpening | undefined,
): void {
	let what: string | null = null;
	let label = "";
	let told: Told | null = null;
	if (
		before?.id &&
		publicName(db, before.id).tellApp &&
		(after === null || placeOf(after) !== placeOf(before))
	) {
		label = before.hostname;
		told = { at: before.hostname, home: false };
		what = `At ${label} the app knows who is there. Without that name as it is, it can get visitors with no name, and may treat them as its owner`;
	} else if (
		after?.enabled &&
		!after.tellApp &&
		(!before?.enabled || placeOf(before) !== placeOf(after))
	) {
		// at home too: an address with sign-in that tells the app, at the same place
		told = toldAt(db, routes, publicPlace(after), { id: after.id });
		if (told) {
			label = after.hostname;
			what = toldSentence(told, label);
		}
	}
	if (what === null || told === null) return;
	if (!allow)
		throw new NeoError(
			"INVALID",
			`${what}. That is done in the panel, with your password.`,
		);
	allow({
		what,
		label,
		instead: endTelling(told),
	});
}

/** A public name that is removed, before anything is changed. Throws NeoError. */
export function assertPublicNameRemovable(
	db: Db,
	name: PublicState,
	allow?: AllowOpening,
): void {
	assertStaysNamed(db, [], null, name, allow);
}

/**
 * Checks a public name that is added (`before` null) or changed, before anything is written. A name that tells the app
 * is never a public address for anyone, and none stands beside it. A public address for anyone beside a sign-in with neod
 * needs the owner's step (`allow`), as a direct port or an open name at home does. Throws NeoError.
 */
export function assertPublicNameAllowed(
	db: Db,
	routes: readonly GatewayRoute[],
	after: PublicState,
	before: PublicState | null,
	allow?: AllowOpening,
): void {
	// a change may open in two ways at once, and the password step counts once
	const once = askedOnce(allow);
	const invalid = (message: string): never => {
		throw new NeoError("INVALID", message);
	};
	if (after.tellApp && after.mode === "public")
		invalid(
			`${after.hostname} tells the app who signed in, so it cannot be a public address for anyone. Switch that off first.`,
		);
	const beside = others(db, after).filter((row) => row.port === after.port);
	if (after.mode === "public") {
		const told = beside.find((row) => publicName(db, row.id).tellApp);
		if (told)
			invalid(
				`${told.hostname} tells the app who signed in, and ${after.hostname} would be a public address for anyone beside it. Switch that off there first.`,
			);
	}
	if (after.tellApp) {
		const open = beside.find((row) => modeOf(row.access) === "public");
		if (open)
			invalid(
				`${open.hostname} is a public address for anyone and leads to the same app. Remove it or put it behind Cloudflare Access first.`,
			);
	}
	assertStaysNamed(db, routes, after, before, once);
	if (!opens(after)) return;
	const label = signInBeside(db, routes, after);
	if (label === null) return;
	// open beside the same sign-in already: nothing opens that was closed
	if (before && opens(before) && signInBeside(db, routes, before) === label)
		return;
	assertOpeningAllowed(
		{
			what: `${label} asks for sign-in with neod, and ${after.hostname} would reach the same app without it`,
			label,
		},
		once,
	);
}

/** The public names that lead to what the address of `route` leads to: a machine, or a stack's service. */
function namesBeside(
	db: Db,
	route: Pick<GatewayRoute, "owner"> & Partial<Pick<GatewayRoute, "upstream">>,
): (typeof publicHostname.$inferSelect)[] {
	const owner = route.owner;
	// a custom app may lead to a machine that has public names of its own
	if (owner.kind === "app") {
		const to = route.upstream;
		if (!to || !("host" in to)) return [];
		return db
			.select()
			.from(publicHostname)
			.where(
				and(
					eq(publicHostname.machineHost, to.host),
					eq(publicHostname.port, to.port),
				),
			)
			.all();
	}
	if (owner.kind === "machine")
		return db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.machineId, owner.uuid))
			.all();
	if (owner.kind !== "stack") return [];
	const service = db
		.select({ service: stackExposure.service })
		.from(stackExposure)
		.where(eq(stackExposure.id, owner.slot ?? ""))
		.get()?.service;
	return service === undefined
		? []
		: publicNamesOfService(db, owner.id, service);
}

/**
 * Whether a public name behind Cloudflare Access leads there: at such a name Cloudflare's list decides who gets in, and
 * what neod ends does not end it there. Without `route`: any such name of a stack or a machine.
 */
export function behindAccess(
	db: Db,
	route?: Pick<GatewayRoute, "owner"> & Partial<Pick<GatewayRoute, "upstream">>,
): boolean {
	const rows = route
		? namesBeside(db, route)
		: db
				.select()
				.from(publicHostname)
				.all()
				.filter((row) => row.kind === "stack" || row.kind === "machine");
	return rows.some((row) => row.enabled && modeOf(row.access) === "access");
}

/** A public name for anyone beside an address. `samePort`: neod knows that it leads to the very port the address does. */
export interface OpenName {
	host: string;
	samePort: boolean;
}

/**
 * The public name for anyone that reaches the machine or service the address `route` leads to, one for its port first;
 * null: none does. For the other order: the sign-in is switched on while such a name stands.
 */
export function publicForAnyone(
	db: Db,
	route: Pick<GatewayRoute, "owner"> & Partial<Pick<GatewayRoute, "upstream">>,
): OpenName | null {
	const port =
		route.upstream && "port" in route.upstream ? route.upstream.port : null;
	const names = namesBeside(db, route).filter(
		(row) => row.enabled && modeOf(row.access) === "public",
	);
	const same = names.find((row) => row.port === port);
	const found = same ?? names[0];
	return found ? { host: found.hostname, samePort: same !== undefined } : null;
}

const reached = (route: Pick<GatewayRoute, "owner">) =>
	route.owner.kind === "machine" ? "machine" : "service";

/** What a question says of such a name: a flat claim only where it leads to the port of the address. */
export const besideSentence = (
	name: OpenName,
	route: Pick<GatewayRoute, "owner">,
): string =>
	name.samePort
		? `the public address ${name.host} lets anyone in without this sign-in`
		: `the public address ${name.host}, open to anyone, reaches the same ${reached(route)} without this sign-in`;

/** Why an address does not begin to tell while a name for anyone leads to its app. */
export const toldBesideAnyone = (host: string): string =>
	`${host} is a public address for anyone and leads to the same app. Remove it or put it behind Cloudflare Access first, or do not tell the app who signed in.`;

/** The whole question, where a change opens nothing and such a name only stays as it was. */
export const staysSentence = (
	name: OpenName,
	route: Pick<GatewayRoute, "owner">,
): string =>
	name.samePort
		? `${name.host} stays open to anyone, without this sign-in`
		: `${name.host} stays open to anyone, and reaches the same ${reached(route)} without this sign-in`;

export function publicNamesOfService(db: Db, stackId: string, service: string) {
	return db
		.select()
		.from(publicHostname)
		.where(
			and(
				eq(publicHostname.stackId, stackId),
				eq(publicHostname.service, service),
			),
		)
		.all();
}

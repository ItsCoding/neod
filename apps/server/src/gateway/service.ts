import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { request as httpsRequest } from "node:https";
import { connect } from "node:net";
import type { CaddyAdmin, HostAddresses, UnitControl } from "@neo/host";
import {
	type ApplyResult,
	type CertificateState,
	CloudflareToken,
	DEFAULT_GATEWAY_SETTINGS,
	GatewayLabel,
	GatewayNames,
	type GatewayRoute,
	GatewaySettings,
	type GatewayStatus,
	internalHost,
	isUnixUpstream,
	LOGIN_LABEL,
	NeoError,
	panelHost,
	panelOrigin,
	plainLine,
	RouteAccess,
	RouteAuth,
	type RouteCheck,
	RouteOwner,
	RouteUpstream,
	type VisitorCheck,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { storedClient } from "../app-login/clients.js";
import {
	besideSentence,
	publicForAnyone,
	toldBesideAnyone,
} from "../app-login/public-rules.js";
import {
	arrivesAtTold,
	assertNoGuestLeftNameless,
	homePlace,
	samePlace,
	toldOpening,
} from "../app-login/told.js";
import { endPlainHttpSessions } from "../auth/session-transport.js";
import type { Db } from "../db/open.js";
import { setting, stackExposure } from "../db/schema.js";
import { inCidrRange } from "../desktop/app-target.js";
import {
	type AppReply,
	type AppRequest,
	appRequest,
	type OwnCheck,
	ownCheck,
} from "./app-request.js";
import {
	accessRanges,
	buildCaddyConfig,
	type CaddyConfig,
	type CaddyTunnelInput,
} from "./caddy-config.js";
import type { SleepInput } from "./caddy-sleep.js";
import { type CertProbe, coversName, probeCertificate } from "./certs.js";
import {
	CLOUDFLARE_API,
	checkCloudflareToken,
	deleteWildcardRecord,
	upsertWildcardRecord,
} from "./cloudflare.js";
import { leadsTo } from "./leads-to.js";
import { otherNeodsOf } from "./other-neod.js";
import {
	assertNoPlaceholders,
	caddyPlaceholders,
	DEFAULT_TOKEN_FILE,
} from "./placeholders.js";
import {
	type AllowOpening,
	assertNoGuestsLetIn,
	assertOpeningAllowed,
	guestsOpening,
	labelHolders,
	type Opening,
	protectedBy,
	RouteStore,
	sameOwner,
	together,
} from "./routes.js";
import {
	last4,
	readTokenFile,
	removeTokenFile,
	writeTokenFile,
} from "./token.js";
import {
	defaultUpstreamPolicy,
	type UpstreamCheck,
	UpstreamPolicies,
} from "./upstream-policy.js";
import { visitorAnswer, visitorRequest } from "./visitor.js";

const SETTINGS_KEY = "gateway";
const TUNNEL_KEY = "gateway.tunnel";

export const GATEWAY_DEFAULTS = {
	adminSocket: "unix//run/neo-caddy/admin.sock|0660",
	storageRoot: "/var/lib/neo-caddy/data",
	debounceMs: 250,
	addressPollMs: 60_000,
	probeEveryMs: 300_000,
	pendingProbeMs: 5_000,
	pendingFailAfterMs: 10 * 60_000,
	expiringDays: 14,
} as const;

/**
 * The gateway as phase 3 and the routers use it ("Gateway contract for phase 3"). Callers never touch Caddy, its
 * socket or its JSON: every route change goes through `putRoute`/`removeRoute` and is applied here.
 */
/**
 * What the loaded configuration asks for where a change should have got further: the value an address had before,
 * `new` for a name that it does not have at all, null when neod cannot tell.
 */
type Running = RouteAuth | "new" | "moved" | null;

/**
 * The change is stored, but the gateway did not load it, so it is not in force yet. Not a refusal: a caller keeps what it
 * stored (the next apply that works puts it in place) and hands the error on.
 */
export class NotLiveError extends NeoError {
	constructor(
		readonly route: GatewayRoute,
		running: Running,
		applied: ApplyResult,
	) {
		const so =
			running === "new"
				? "the name is not live yet"
				: running === "neo" && route.auth === "login"
					? "it still asks for the neod desktop only"
					: running === "none"
						? "the app is still open"
						: running === "moved"
							? "the change is not in force and nobody gets in there until it is"
							: null;
		const why = applied.message ?? "Caddy did not load the configuration";
		super(
			"UNAVAILABLE",
			so
				? `Saved, but the gateway could not apply it yet, so ${so}: ${why}`
				: `Saved, but the gateway could not load its configuration: ${why}`,
		);
	}
}

/** For `.catch`: a change that is stored but not live is a change all the same, so it is logged before the error goes on. */
export function onNotLive(log: (route: GatewayRoute) => void) {
	return (error: unknown): never => {
		if (error instanceof NotLiveError) log(error.route);
		throw error;
	};
}

export interface GatewayService {
	/** Whether the last apply did not get the configuration into Caddy. */
	applyFailed(): boolean;
	status(): Promise<GatewayStatus>;
	routes(): GatewayRoute[];
	/** Every route of one stack or machine, whatever its slot, sorted by label (empty when it has none). */
	routesOf(kind: "stack" | "machine", ref: string): GatewayRoute[];
	/** Upsert by owner. CONFLICT: the label is taken. INVALID: the upstream is refused by the policy. UNAVAILABLE: not configured. */
	putRoute(input: {
		owner: RouteOwner;
		label: GatewayLabel;
		upstream: RouteUpstream;
		access?: RouteAccess;
		/** Omitted: the route keeps its choice (`none` for a new route), so moving an upstream never widens a desktop-only route. */
		auth?: RouteAuth;
		/** The address leads to something else now: its passes are made for a new id. */
		elsewhere?: boolean;
		/** The owner's password step, for a sign-in that lets more in (`confirmSignIn`). */
		allow?: AllowOpening;
	}): Promise<GatewayRoute>;
	/**
	 * Before an address starts to ask for sign-in and before anything is written: says what that opens (a public address
	 * for anyone beside it, the guests of a desktop-only address) and takes the owner's step for all of it at once. Throws
	 * INVALID where the call may not go on.
	 */
	confirmSignIn(
		route: Pick<GatewayRoute, "owner" | "label">,
		previous: RouteAuth | undefined,
		allow?: AllowOpening,
		/** The call had the owner's word on the guests getting in already (`widen`). */
		guestsSaid?: boolean,
	): void;
	/** Changes only who may open a route (`none` or `neo`). NOT_FOUND: no such route. UNAVAILABLE: not configured. */
	setRouteAuth(
		id: string,
		auth: RouteAuth,
		/**
		 * `widen`: the caller may take the address off `login`, or has said that the guests get in with it (it has had the
		 * owner's password step). `allow`: that step, for a sign-in that lets more in (`confirmSignIn`). `confirmed`: the
		 * caller took it already.
		 */
		options?: { widen?: boolean; allow?: AllowOpening; confirmed?: boolean },
	): Promise<GatewayRoute>;
	/**
	 * Throws INVALID when an address holding `stored` may not be set to `login`: the feature is off, or the gateway has no
	 * valid certificate.
	 */
	assertLoginOffered(stored: RouteAuth | undefined): Promise<void>;
	/** No-op when absent. */
	removeRoute(owner: RouteOwner, allow?: AllowOpening): Promise<void>;
	/** Removes every route of one stack or machine, whatever its slot; returns how many (0 when none, then nothing is applied). */
	removeOwnerRoutes(kind: "stack" | "machine", ref: string): Promise<number>;
	/** What the last configuration Caddy took asks for the route; null: it does not serve it, or none was taken yet. */
	appliedAuth(id: string): RouteAuth | null;
	/** What a visitor who is not signed in gets for the route's name at `/` and at `paths`, asked through the gateway. */
	checkVisitor(id: string, paths?: readonly string[]): Promise<VisitorCheck>;
	/** Throws NeoError INVALID when the route's stored upstream would be refused by the policy now (the frame probe dials it). */
	assertRouteUpstream(route: GatewayRoute): void;
	/**
	 * This server's own address that the loaded gateway answers on, that this server holds now and that this route lets a
	 * request in from: a request to it comes from it. Null before anything is loaded, and where there is no such address.
	 */
	ownAddress(routeId: string): Promise<string | null>;
	/** Why neod sends nothing to its own gateway for this route now, in words; null: the certificate checks. */
	ownRequestProblem(routeId: string): Promise<string | null>;
	/** One request to an app through the gateway, at that address. Null: there is none, or no answer came. */
	appRequest(
		routeId: string,
		request: AppRequest,
		options: { limit: number },
	): Promise<AppReply | null>;
	/** The same check for an upstream that is not stored (yet): the policies of the owner's kind. Throws NeoError INVALID. */
	assertUpstream(owner: RouteOwner, upstream: RouteUpstream): void;
	/**
	 * Routes that are stored but left out of Caddy's configuration because their upstream no longer passes the policy of
	 * their owner kind (a custom app whose address became one of this host's, 9.11). Empty in the usual case.
	 */
	disabledRoutes(): { routeId: string; reason: string }[];
	/**
	 * The https origins that may frame a desktop-only app: the panel's own, and published panel names of the same site
	 * (a frame of another site cannot hold the Strict grant cookie). Empty while the gateway is not configured.
	 */
	framePanelOrigins(): string[];
	/** Runs `fn` (refresh what a policy reads) before every periodic re-check of the app routes; returns the unregister function. */
	registerRecheck(fn: () => Promise<void>): () => void;
	/** Re-checks the app routes now; applies when the set of disabled routes changed. */
	recheckApps(): Promise<void>;
	verifyRoute(id: string): Promise<RouteCheck>;
	/** Serialised and debounced (250 ms); `POST /load` only when the configuration changed (or `force`). */
	apply(opts?: { force?: boolean }): Promise<ApplyResult>;
	/** Additive: every check registered for a kind runs after the default policy; any throw refuses. */
	registerUpstreamPolicy(
		kind: RouteOwner["kind"],
		check: (upstream: RouteUpstream, owner?: RouteOwner) => void,
	): () => void;
	/** Stored and fed into every configuration; phase 3 defines the fields. */
	setTunnel(input: CaddyTunnelInput | null): Promise<void>;
	onChange(listener: (status: GatewayStatus) => void): () => void;

	// -- management, used by the router and the panel (not part of the contract phase 3 relies on)
	names(): GatewayNames | null;
	/** `https://neo.<sub>.<base>` once configured. */
	panelOrigin(): string | null;
	locked(): boolean;
	setLocked(locked: boolean): void;
	checkToken(input: { base: string; token: string }): Promise<{ zone: string }>;
	configure(input: {
		names: GatewayNames;
		token?: string;
	}): Promise<GatewayStatus>;
	renew(): Promise<void>;
	/** Creates or updates (`ip`) or deletes (`null`) the public A record `*.<zone>` at Cloudflare, with the DNS token. */
	publicWildcard(ip: string | null): Promise<void>;
	disable(): Promise<void>;
	/** Applies once if configured and starts the periodic address check and certificate probe. */
	start(): Promise<void>;
	stop(): void;
}

export interface GatewayDeps {
	db: Db;
	clock: () => number;
	caddy: CaddyAdmin;
	units: UnitControl;
	addresses: HostAddresses;
	panelPort: number;
	issuer: "acme" | "internal";
	acmeCa: "production" | "staging";
	/** Default `/var/lib/neo-gateway/caddy/cf-dns-token`. */
	tokenFile?: string;
	adminSocket?: string;
	storageRoot?: string;
	/**
	 * The one directory a VS Code route's unix socket may be in (default `/var/lib/neo-gateway/vscode`: neo's, group of the
	 * gateway's account, mode 2750). No route of any other kind may name a socket.
	 */
	vscodeSocketDir?: string;
	/** The addresses of this host; an upstream may not be one of them. Default: none (tests), main passes the interfaces. */
	ownAddresses?: () => readonly string[];
	cloudflare?: { api?: string; fetch?: typeof fetch };
	/** Default `probeCertificate` (node:tls). */
	probe?: (address: string, servername: string) => Promise<CertProbe | null>;
	/** Default: a page view through the gateway itself, without a cookie (`visitorCheck`). */
	visitorRequest?: (
		address: string,
		host: string,
		path?: string,
	) => Promise<{ status: number; location: string | null } | null>;
	/** The request of `appRequest` (a test's own gateway). */
	/** The handshake with this server's own gateway before the Assistant's request; a test plays it. */
	ownCheck?: (address: string, host: string) => Promise<OwnCheck>;
	appRequest?: typeof appRequest;
	/** Default: a request through the gateway itself. */
	gatewayRequest?: (
		address: string,
		host: string,
	) => Promise<{ status: number; sans: string[]; notAfter: number } | null>;
	log?: { warn(o: object, m: string): void; error(o: object, m: string): void };
	debounceMs?: number;
	addressPollMs?: number;
	probeEveryMs?: number;
	/** How soon the certificate is probed again while there is none. Default 5 s. */
	pendingProbeMs?: number;
	/** The Unix socket of neo's service-auth listener, which desktop-only routes ask. Default `SVC_AUTH_DEFAULT_SOCKET`. */
	svcAuthSocket?: string;
	/** The socket of the sign-in host `login.<zone>` (feature `app-login`); without it the zone has no sign-in host. */
	appLoginSocket?: string;
	/** The id the passes of an address are made for, for what each route says of itself (`leads-to.ts`). */
	audienceOf?: (route: GatewayRoute) => string | null;
	/** The same for the tunnel's checked public names, by host; `routes` are the addresses at home. */
	publicIdOf?: (host: string, routes: readonly GatewayRoute[]) => string;
	/** Stacks with Sleep when idle, read on every apply (`sleep/service.ts`). */
	sleep?: () => SleepInput | undefined;
	/** Published panel origins that may frame a desktop-only app (same site only; the caller filters). Read on every apply. */
	extraPanelOrigins?: () => string[];
	/** The state lock is configured: Caddy also gets the panel name's own certificate for the lock page (caddy-config.ts). */
	unlockCertificate?: boolean;
	/** Called after Caddy took a new configuration (the lock page's certificate is copied then). Never throws into the apply. */
	onLoaded?: () => void;
}

/** JSON with sorted keys, so two configurations compare by content and not by key order. */
export function canonicalJson(value: unknown): string {
	const sort = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(sort);
		if (typeof v === "object" && v !== null)
			return Object.fromEntries(
				Object.entries(v as Record<string, unknown>)
					.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
					.map(([k, x]) => [k, sort(x)]),
			);
		return v;
	};
	return JSON.stringify(sort(value));
}

export function readGatewaySettings(db: Db): GatewaySettings {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, SETTINGS_KEY))
		.get();
	const stored = GatewaySettings.safeParse(row?.value);
	return stored.success ? stored.data : { ...DEFAULT_GATEWAY_SETTINGS };
}

/** Locks the panel to loopback, or opens the plain address again (also used by `neo gateway unlock`, which has no service). */
export function setGatewayLocked(db: Db, locked: boolean, now: number): void {
	const s = readGatewaySettings(db);
	db.$client.transaction(() => {
		writeSetting(
			db,
			SETTINGS_KEY,
			GatewaySettings.parse({ ...s, locked, lockedAt: locked ? now : null }),
			now,
		);
		// The panel moves to https: what was signed in over plain http ends with it.
		if (locked) endPlainHttpSessions(db, now);
	})();
}

function writeSetting(db: Db, key: string, value: unknown, now: number): void {
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

const wait = (ms: number) =>
	new Promise<void>((resolve) => setTimeout(resolve, ms));

type Listen = {
	lan: string | null;
	tailscale: string | null;
	lanCidr: string | null;
};

export class Gateway implements GatewayService {
	private readonly db: Db;
	private readonly clock: () => number;
	private readonly store: RouteStore;
	private readonly policies: UpstreamPolicies;
	private readonly tokenFile: string;
	private readonly listeners = new Set<(s: GatewayStatus) => void>();

	private timer: ReturnType<typeof setTimeout> | undefined;
	private waiters: Array<(r: ApplyResult) => void> = [];
	private forceNext = false;
	private chain: Promise<unknown> = Promise.resolve();
	private lastHash: string | null = null;
	private lastApply: GatewayStatus["caddy"]["lastApply"] = null;
	private applied: Listen | null = null;
	/** The marks of another neod that the loaded configuration was built with. */
	private appliedMarks = "[]";
	private lastProbe: { at: number; probe: CertProbe | null } | null = null;
	private pendingSince: number | null = null;
	private intervals: Array<ReturnType<typeof setInterval>> = [];
	private readonly rechecks = new Set<() => Promise<void>>();
	/** Routes left out of the configuration: id to reason (see `disabledRoutes`). */
	private disabled = new Map<string, string>();
	/** What the last configuration Caddy took asks for, per route it serves. */
	private loadedAuths: ReadonlyMap<string, RouteAuth> = new Map();
	/** Routes narrowed since the last apply that worked: route id to what the loaded configuration asks for. */
	private readonly unapplied = new Map<string, RouteAuth | "new">();
	private retry: ReturnType<typeof setTimeout> | undefined;
	/** Set by `stop()`: a probe that was in flight must not touch the database or schedule another one. */
	private stopped = false;

	constructor(private readonly deps: GatewayDeps) {
		this.db = deps.db;
		this.clock = deps.clock;
		this.store = new RouteStore(deps.db, deps.clock);
		this.tokenFile = deps.tokenFile ?? DEFAULT_TOKEN_FILE;
		const own = deps.ownAddresses ?? (() => []);
		this.policies = new UpstreamPolicies(
			defaultUpstreamPolicy(own),
			deps.vscodeSocketDir,
		);
	}

	// ---- settings -------------------------------------------------------------------------------

	private settings(): GatewaySettings {
		return readGatewaySettings(this.db);
	}

	private save(next: GatewaySettings): void {
		writeSetting(
			this.db,
			SETTINGS_KEY,
			GatewaySettings.parse(next),
			this.clock(),
		);
	}

	names(): GatewayNames | null {
		return this.settings().names;
	}

	panelOrigin(): string | null {
		const names = this.names();
		return names ? panelOrigin(names) : null;
	}

	locked(): boolean {
		return this.settings().locked;
	}

	setLocked(locked: boolean): void {
		setGatewayLocked(this.db, locked, this.clock());
		void this.emit();
	}

	// ---- routes ---------------------------------------------------------------------------------

	routes(): GatewayRoute[] {
		return this.store.list();
	}

	routesOf(kind: "stack" | "machine", ref: string): GatewayRoute[] {
		return this.store.allOf(kind, ref);
	}

	registerUpstreamPolicy(
		kind: RouteOwner["kind"],
		check: UpstreamCheck,
	): () => void {
		return this.policies.register(kind, check);
	}

	/** What a route of this address would say of itself in a configuration built now. */
	#built(route: GatewayRoute): string {
		return leadsTo(
			this.deps.audienceOf?.(route) ?? "",
			route,
			otherNeodsOf(this.db, [route]).get(route.id),
		);
	}

	applyFailed(): boolean {
		return this.lastApply?.ok === false;
	}

	async putRoute(input: {
		owner: RouteOwner;
		label: GatewayLabel;
		upstream: RouteUpstream;
		access?: RouteAccess;
		auth?: RouteAuth;
		elsewhere?: boolean;
		/** What the address already was, where its route was taken away for a change and is put again. */
		stored?: RouteAuth;
		/** The owner's password step, for a sign-in that lets more in than the address did (`confirmSignIn`). */
		allow?: AllowOpening;
	}): Promise<GatewayRoute> {
		if (!this.names())
			throw new NeoError(
				"UNAVAILABLE",
				"Set up the gateway first (Settings > Network)",
			);
		if (input.owner.kind === "panel")
			throw new NeoError("INVALID", "The panel's own route is built in");
		// Everything is parsed again: a caller is trusted to be a part of neo, a string in it is not. The owner too: a slot
		// that breaks the contract would be stored, hold its label, and then be skipped by list().
		const owner = RouteOwner.safeParse(input.owner);
		if (!owner.success)
			throw new NeoError("INVALID", "That route owner is not valid");
		const label = GatewayLabel.safeParse(input.label);
		if (!label.success)
			throw new NeoError(
				"INVALID",
				label.error.issues[0]?.message ?? "That name is not valid",
			);
		const upstream = RouteUpstream.safeParse(input.upstream);
		if (!upstream.success)
			throw new NeoError(
				"INVALID",
				upstream.error.issues[0]?.message ?? "That address is not valid",
			);
		const access = RouteAccess.safeParse(input.access ?? { kind: "any" });
		if (!access.success)
			throw new NeoError(
				"INVALID",
				access.error.issues[0]?.message ?? "That access is not valid",
			);
		const auth =
			input.auth === undefined ? undefined : RouteAuth.safeParse(input.auth);
		if (auth && !auth.success)
			throw new NeoError("INVALID", "That route access is not valid");
		// A shell and the files of a login user: the VS Code route is desktop-only and nothing can say otherwise.
		if (input.owner.kind === "vscode" && auth?.success && auth.data !== "neo")
			throw new NeoError(
				"INVALID",
				"The VS Code server is only reachable through the neod desktop",
			);
		this.policies.check(owner.data.kind, upstream.data, owner.data);
		// A label that only an internal name of a stack holds (no route yet, or switched off) is not free either, nor one neod
		// keeps for itself; said here, so that nothing is asked of the owner for a change that is then refused.
		const taken = labelHolders(this.db, label.data).find(
			(h) => !sameOwner(h.owner, owner.data),
		);
		if (taken)
			throw new NeoError(
				"CONFLICT",
				`The name ${label.data} is already in use`,
			);
		const existing = this.store.byOwner(owner.data);
		const previous = existing?.auth ?? input.stored;
		// a told address that moves begins to tell where it goes
		if (
			existing &&
			previous === "login" &&
			(input.auth ?? previous) === "login" &&
			storedClient(this.db, owner.data)?.policy.tellApp === true
		) {
			const from = homePlace(this.db, existing);
			const to = homePlace(this.db, {
				owner: owner.data,
				upstream: upstream.data,
			});
			if (to && !(from && samePlace(from, to))) {
				const open = publicForAnyone(this.db, {
					owner: owner.data,
					upstream: upstream.data,
				});
				if (open?.samePort)
					throw new NeoError("INVALID", toldBesideAnyone(open.host));
				assertNoGuestLeftNameless(this.db, this.store.list(), to, {
					owner: owner.data,
					auth: previous,
				});
			}
		}
		// an address that tells nothing keeps no guest where it comes to lead to an app that is told a name
		const elsewhere =
			input.elsewhere === true ||
			(existing !== undefined &&
				arrivesAtTold(this.db, this.store.list(), existing, upstream.data));
		// before the put, which may give the address a new id for its passes
		const builtBefore = existing ? this.#built(existing) : null;
		if (input.auth === "login") {
			await this.assertLoginOffered(previous);
			// a stack's name keeps its choice in its own row, which the calls that write it ask about themselves
			if (previous !== "login" && this.#rowAuth(owner.data) !== "login")
				this.confirmSignIn(
					{ owner: owner.data, label: label.data, upstream: upstream.data },
					previous,
					input.allow,
				);
		}
		if (owner.data.kind === "machine")
			this.#assertMachineNotOpened(owner.data, upstream.data, input.auth);
		const route = this.store.put({
			owner: owner.data,
			label: label.data,
			upstream: upstream.data,
			access: access.data,
			...(elsewhere ? { elsewhere: true } : {}),
			...(input.owner.kind === "vscode"
				? { auth: "neo" as const }
				: auth?.success
					? { auth: auth.data }
					: {}),
			// a sign-in put here has been asked about above, or by the call that wrote the stack's row
			...(input.auth === "login" ? { guestsAsked: true } : {}),
		});
		const applied = await this.apply();
		const running = this.#running(route, previous, applied);
		// VS Code's name is desktop-only from the start and nothing else: while it is not loaded it is only unreachable,
		// which does not stop the server from starting
		if (running !== null && owner.data.kind !== "vscode")
			throw new NotLiveError(route, running, applied);
		// an address with sign-in that leads elsewhere now: the change is not there until Caddy has it
		if (
			!applied.ok &&
			route.auth === "login" &&
			(builtBefore === null
				? input.stored === "login"
				: builtBefore !== this.#built(route))
		)
			throw new NotLiveError(route, "moved", applied);
		return route;
	}

	/**
	 * Whether a change only lets more in than the loaded configuration asks, so that a failed apply is nothing to report:
	 * the stricter configuration stays.
	 */
	#opens(route: GatewayRoute, previous: RouteAuth | undefined): boolean {
		if (route.auth === "none") return true;
		// off `login`, unless the loaded configuration never got as far as asking for it
		const loaded = this.unapplied.get(route.id);
		return (
			previous === "login" &&
			route.auth === "neo" &&
			loaded !== "none" &&
			loaded !== "new"
		);
	}

	/**
	 * After the apply that followed a change of a route: what the loaded configuration still asks for, when that is less
	 * than the route's new value; null when there is nothing to say.
	 */
	#running(
		route: GatewayRoute,
		previous: RouteAuth | undefined,
		applied: ApplyResult,
	): RouteAuth | "new" | null {
		if (applied.ok) return null;
		if (this.#opens(route, previous)) {
			this.unapplied.delete(route.id);
			return null;
		}
		if (previous !== route.auth && !this.unapplied.has(route.id))
			this.unapplied.set(route.id, previous ?? "new");
		return this.unapplied.get(route.id) ?? null;
	}

	#rowAuth(owner: RouteOwner): RouteAuth | undefined {
		if (owner.kind !== "stack") return undefined;
		return this.db
			.select({ auth: stackExposure.auth })
			.from(stackExposure)
			.where(
				and(
					eq(stackExposure.id, owner.slot ?? ""),
					eq(stackExposure.stackId, owner.id),
				),
			)
			.get()?.auth;
	}

	/**
	 * What starting to ask for sign-in opens: a public name beside it that lets anyone reach the same app without it
	 * (`app-login/public-rules.ts`), and the guests of a desktop-only address. Said together and confirmed once; without
	 * the owner's step the call is refused. Every call that makes an address ask for sign-in comes through here, before it
	 * writes anything.
	 */
	confirmSignIn(
		route: Pick<GatewayRoute, "owner" | "label"> &
			Partial<Pick<GatewayRoute, "upstream">>,
		previous: RouteAuth | undefined,
		allow?: AllowOpening,
		guestsSaid = false,
	): void {
		const openings: Opening[] = [];
		const open = publicForAnyone(this.db, route);
		// whatever call brings the sign-in back, the address begins to tell again: refused where the sign-in settings are
		if (
			previous !== "login" &&
			storedClient(this.db, route.owner)?.policy.tellApp === true
		) {
			if (open?.samePort)
				throw new NeoError("INVALID", toldBesideAnyone(open.host));
			assertNoGuestLeftNameless(
				this.db,
				this.store.list(),
				homePlace(this.db, route),
				{ owner: route.owner, auth: previous ?? "neo" },
			);
		}
		if (open) {
			const sentence = besideSentence(open, route);
			const what = sentence.charAt(0).toUpperCase() + sentence.slice(1);
			if (!allow)
				throw new NeoError(
					"INVALID",
					`${what}. Remove it or put it behind Cloudflare Access first.`,
				);
			openings.push({
				what,
				label: route.label,
				instead:
					"remove that public address or put it behind Cloudflare Access first",
			});
		}
		// an address that was open let visitors in with no name already
		const nameless =
			previous !== "none" &&
			storedClient(this.db, route.owner)?.policy.tellApp !== true
				? toldOpening(
						this.db,
						this.store.list(),
						homePlace(this.db, route),
						route.label,
						{ owner: route.owner },
					)
				: null;
		if (nameless) {
			if (!allow) assertOpeningAllowed(nameless);
			openings.push(nameless);
		}
		const guests = guestsSaid
			? null
			: guestsOpening(this.db, route, previous, "login");
		if (guests) {
			if (!allow)
				assertNoGuestsLetIn(this.db, route.owner, previous ?? "", "login");
			openings.push(guests);
		}
		const [first, ...rest] = openings;
		if (first) allow?.(together([first, ...rest]));
	}

	/**
	 * A machine's addresses are saved by calls that carry no password step, so it is here that an address without sign-in
	 * is not added beside one that asks for it. (Names of stacks and custom apps are checked where their calls are.)
	 */
	#assertMachineNotOpened(
		owner: RouteOwner,
		upstream: RouteUpstream,
		wanted: RouteAuth | undefined,
	): void {
		const existing = this.store.byOwner(owner);
		if ((wanted ?? existing?.auth ?? "none") !== "none") return;
		// the machine's address may have changed: an open address that follows it, same port and scheme, opens nothing new
		const stays =
			existing?.auth === "none" &&
			"host" in existing.upstream &&
			"host" in upstream &&
			existing.upstream.port === upstream.port &&
			existing.upstream.scheme === upstream.scheme;
		if (stays) return;
		// first: its way out is the one to take, whether or not that address also tells the app
		const beside = protectedBy(this.store.list(), owner, upstream);
		if (beside)
			assertOpeningAllowed({
				what: `${beside.label} asks for sign-in with neod, and this address would reach the same machine without it (for the neod desktop only it can be added)`,
				label: beside.label,
			});
		assertOpeningAllowed(
			toldOpening(
				this.db,
				this.store.list(),
				homePlace(this.db, { owner, upstream }),
				"this address",
				{ owner },
			),
		);
	}

	/**
	 * `login` leads to the sign-in host, over TLS: nothing is newly set to it without the feature, nor while there is no
	 * valid certificate, which would only shut visitors out.
	 */
	async assertLoginOffered(stored: RouteAuth | undefined): Promise<void> {
		if (stored === "login") return;
		if (!this.deps.appLoginSocket)
			throw new NeoError(
				"INVALID",
				"Sign-in with neod is not switched on (the feature app-login)",
			);
		// not looked at yet, or there was none when it was
		if (!this.lastProbe?.probe) await this.probeNow();
		const { state } = this.certificate(this.settings());
		if (state !== "valid" && state !== "expiring")
			throw new NeoError(
				"INVALID",
				"Sign-in with neod needs the gateway's certificate, and there is no valid one yet (Settings > Network)",
			);
	}

	async setRouteAuth(
		id: string,
		auth: RouteAuth,
		options: {
			widen?: boolean;
			allow?: AllowOpening;
			confirmed?: boolean;
		} = {},
	): Promise<GatewayRoute> {
		if (!this.names())
			throw new NeoError(
				"UNAVAILABLE",
				"Set up the gateway first (Settings > Network)",
			);
		const parsed = RouteAuth.safeParse(auth);
		if (!parsed.success)
			throw new NeoError("INVALID", "That route access is not valid");
		const found = this.store.byId(id);
		const previous = found?.auth;
		if (parsed.data === "login") {
			await this.assertLoginOffered(previous);
			if (found && previous !== "login" && !options.confirmed)
				this.confirmSignIn(found, previous, options.allow, options.widen);
		}
		const route = this.store.setAuth(id, parsed.data, {
			widen: options.widen,
			// a sign-in put here has been asked about just above, or by the caller
			guestsAsked: parsed.data === "login",
		});
		const applied = await this.apply();
		// Narrowing must not claim success while Caddy still serves the app openly. The stored choice stays (the safe
		// direction: the next successful apply puts it in place); the caller is told it is not live yet.
		const opens = this.#opens(route, previous);
		const running = this.#running(route, previous, applied);
		if (!applied.ok && !opens) throw new NotLiveError(route, running, applied);
		return route;
	}

	assertRouteUpstream(route: GatewayRoute): void {
		this.assertUpstream(route.owner, route.upstream);
	}

	async ownAddress(routeId: string): Promise<string | null> {
		const route = this.store.byId(routeId);
		const applied = this.applied;
		if (!route || !applied) return null;
		// looked at now: an address of the last load may be somebody else's by this time
		const now = await this.listen();
		const ranges = accessRanges(route.access, applied.lanCidr);
		return (
			[
				applied.lan === now.lan ? applied.lan : null,
				applied.tailscale === now.tailscale ? applied.tailscale : null,
			].find(
				(address): address is string =>
					address !== null &&
					(ranges === null ||
						ranges.some((range) => inCidrRange(address, range))),
			) ?? null
		);
	}

	async ownRequestProblem(routeId: string): Promise<string | null> {
		const route = this.store.byId(routeId);
		const names = this.names();
		const address = await this.ownAddress(routeId);
		if (!route || !names || !address) return "The gateway is not running.";
		const seen = await (this.deps.ownCheck ?? ownCheck)(
			address,
			internalHost(route.label, names),
		);
		if (seen === "ok") return null;
		return seen === "certificate"
			? "neod cannot check the gateway's certificate for this address, so it sends nothing there (Settings > Names & DNS)."
			: "The gateway does not answer on this server's own address for this name.";
	}

	async appRequest(
		routeId: string,
		request: AppRequest,
		options: { limit: number },
	): Promise<AppReply | null> {
		const route = this.store.byId(routeId);
		const names = this.names();
		const address = await this.ownAddress(routeId);
		if (!route || !names || !address) return null;
		return (this.deps.appRequest ?? appRequest)(
			address,
			internalHost(route.label, names),
			request,
			options,
		);
	}

	assertUpstream(owner: RouteOwner, upstream: RouteUpstream): void {
		this.policies.check(owner.kind, upstream, owner);
	}

	disabledRoutes(): { routeId: string; reason: string }[] {
		return [...this.disabled].map(([routeId, reason]) => ({ routeId, reason }));
	}

	registerRecheck(fn: () => Promise<void>): () => void {
		this.rechecks.add(fn);
		return () => void this.rechecks.delete(fn);
	}

	/** The app routes whose upstream no longer passes their owner's policy, with the reason. */
	private evaluateApps(routes: GatewayRoute[]): Map<string, string> {
		const out = new Map<string, string>();
		for (const route of routes) {
			if (route.owner.kind !== "app" && route.owner.kind !== "vscode") continue;
			try {
				this.policies.check(route.owner.kind, route.upstream, route.owner);
			} catch (error) {
				out.set(
					route.id,
					error instanceof NeoError ? error.message : "The address was refused",
				);
			}
		}
		return out;
	}

	async recheckApps(): Promise<void> {
		for (const fn of this.rechecks) await fn().catch(() => undefined);
		const now = this.evaluateApps(this.store.list());
		const same =
			now.size === this.disabled.size &&
			[...now].every(([id, reason]) => this.disabled.get(id) === reason);
		if (!same) await this.apply();
	}

	async removeRoute(owner: RouteOwner, allow?: AllowOpening): Promise<void> {
		// removing a machine's address with the sign-in takes the owner's step (deleting the machine goes another way)
		const found =
			owner.kind === "machine" ? this.store.byOwner(owner) : undefined;
		if (found?.auth === "login")
			assertOpeningAllowed(
				{
					what: `${found.label} asks for sign-in with neod, and an address made after it would be open`,
					label: found.label,
					instead: "leave it as it is",
				},
				allow,
			);
		// its guests go with it: the store ends the rights of a machine's address
		if (!this.store.remove(owner)) return;
		await this.apply();
	}

	async removeOwnerRoutes(
		kind: "stack" | "machine",
		ref: string,
	): Promise<number> {
		const removed = this.store.removeAll(kind, ref);
		if (removed > 0) await this.apply();
		return removed;
	}

	async verifyRoute(id: string): Promise<RouteCheck> {
		const route = this.store.byId(id);
		const names = this.names();
		if (!route || !names) throw new NeoError("NOT_FOUND", "No such route");
		const at = this.clock();
		const place = isUnixUpstream(route.upstream)
			? route.upstream.path
			: `${route.upstream.host}:${route.upstream.port}`;
		const upstream = await tcpCheck(
			isUnixUpstream(route.upstream)
				? { path: route.upstream.path }
				: { host: route.upstream.host, port: route.upstream.port },
		);
		const address = this.applied?.lan ?? this.applied?.tailscale ?? null;
		let gateway: RouteCheck["gateway"] = { status: null, ms: null };
		let certificate: RouteCheck["certificate"] = "missing";
		if (address) {
			const started = Date.now();
			const answer = await (this.deps.gatewayRequest ?? defaultGatewayRequest)(
				address,
				internalHost(route.label, names),
			);
			if (answer) {
				gateway = { status: answer.status, ms: Date.now() - started };
				certificate =
					answer.notAfter < this.clock()
						? "expired"
						: coversName(answer.sans, internalHost(route.label, names))
							? "ok"
							: "mismatch";
			}
		}
		const message =
			upstream !== "ok"
				? `The app at ${place} ${upstream === "refused" ? "refused the connection" : "did not answer"}`
				: gateway.status === null
					? "The gateway did not answer for this name"
					: gateway.status >= 500
						? `The app answered ${gateway.status}`
						: "The name works";
		return { at, upstream, gateway, certificate, message };
	}

	appliedAuth(id: string): RouteAuth | null {
		return this.loadedAuths.get(id) ?? null;
	}

	async checkVisitor(
		id: string,
		paths: readonly string[] = [],
	): Promise<VisitorCheck> {
		const route = this.store.byId(id);
		const names = this.names();
		if (!route || !names) throw new NeoError("NOT_FOUND", "No such route");
		const at = this.clock();
		const host = internalHost(route.label, names);
		const ask = this.deps.visitorRequest ?? visitorRequest;
		// `/x/*` is asked as what lies below it
		const wanted = new Set([
			"/",
			...paths.map((p) => (p.endsWith("/*") ? p.slice(0, -1) : p)),
		]);
		const addresses = (["lan", "tailscale"] as const).flatMap((from) => {
			const address = this.applied?.[from];
			return address ? [{ from, address }] : [];
		});
		const asked = await Promise.all(
			addresses.flatMap(({ from, address }) =>
				[...wanted].map(async (path) => ({
					from,
					path,
					reply: await ask(address, host, path),
				})),
			),
		);
		return visitorAnswer(at, asked, internalHost(LOGIN_LABEL, names));
	}

	async setTunnel(input: CaddyTunnelInput | null): Promise<void> {
		// Wrapped, because a JSON null is not storable in the NOT NULL value column.
		writeSetting(this.db, TUNNEL_KEY, { input }, this.clock());
		await this.apply();
	}

	private tunnel(): CaddyTunnelInput | undefined {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, TUNNEL_KEY))
			.get();
		const stored = (row?.value as { input?: unknown } | undefined)?.input;
		return stored && typeof stored === "object"
			? (stored as CaddyTunnelInput)
			: undefined;
	}

	framePanelOrigins(): string[] {
		const names = this.names();
		return names ? this.panelOrigins(names) : [];
	}

	/** The panel's own origin and the published panel names of the same site (they may frame a desktop-only app). */
	private panelOrigins(names: GatewayNames): string[] {
		const out = new Set<string>([panelOrigin(names)]);
		let extra: string[] = [];
		try {
			extra = this.deps.extraPanelOrigins?.() ?? [];
		} catch {
			// a source that throws adds nothing
		}
		for (const origin of extra) {
			if (
				!/^https:\/\/[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?(:[0-9]{1,5})?$/.test(
					origin,
				)
			)
				continue;
			const host = new URL(origin).hostname;
			if (host === names.base || host.endsWith(`.${names.base}`))
				out.add(origin);
		}
		return [...out].slice(0, 8);
	}

	// ---- apply ----------------------------------------------------------------------------------

	apply(opts: { force?: boolean } = {}): Promise<ApplyResult> {
		return new Promise((resolve) => {
			this.forceNext ||= opts.force === true;
			this.waiters.push(resolve);
			if (this.timer === undefined) {
				this.timer = setTimeout(
					() => void this.flush(),
					this.deps.debounceMs ?? GATEWAY_DEFAULTS.debounceMs,
				);
			}
		});
	}

	private async flush(): Promise<void> {
		this.timer = undefined;
		const waiters = this.waiters;
		const force = this.forceNext;
		this.waiters = [];
		this.forceNext = false;
		// One run at a time: a run that starts while another is in flight waits for it.
		const run = this.chain.then(() => this.runApply(force));
		this.chain = run.catch(() => undefined);
		const result = await run.catch(
			(error: unknown): ApplyResult => ({
				ok: false,
				changed: false,
				message:
					error instanceof NeoError
						? error.message
						: "The gateway could not be configured",
			}),
		);
		if (result.ok) this.unapplied.clear();
		for (const resolve of waiters) resolve(result);
	}

	private async listen(): Promise<Listen> {
		const [lan, tailscale, lanCidr] = await Promise.all([
			this.deps.addresses.lan().catch(() => null),
			this.deps.addresses.tailscale().catch(() => null),
			this.deps.addresses.lanCidr().catch(() => null),
		]);
		return { lan, tailscale, lanCidr };
	}

	private async runApply(force: boolean): Promise<ApplyResult> {
		const settings = this.settings();
		if (!settings.names)
			return { ok: true, changed: false, message: "The gateway is not set up" };
		const at = this.clock();
		const record = (ok: boolean, message: string | null): void => {
			this.lastApply = { at, ok, message };
		};
		try {
			const listen = await this.listen();
			// A route whose upstream no longer passes its owner's policy is left out (and reported), not served.
			const all = this.store.list();
			this.disabled = this.evaluateApps(all);
			const publicIdOf = this.deps.publicIdOf;
			const otherNeods = otherNeodsOf(this.db, all);
			const served = all.filter((r) => !this.disabled.has(r.id));
			const loaded = () => {
				this.loadedAuths = new Map(served.map((r) => [r.id, r.auth]));
			};
			const config = buildCaddyConfig({
				names: settings.names,
				listen: { lan: listen.lan, tailscale: listen.tailscale },
				lanCidr: listen.lanCidr,
				panelPort: this.deps.panelPort,
				routes: served,
				...(this.deps.audienceOf ? { audienceOf: this.deps.audienceOf } : {}),
				...(publicIdOf
					? { publicIdOf: (host: string) => publicIdOf(host, all) }
					: {}),
				svcAuthSocket: this.deps.svcAuthSocket,
				...(this.deps.appLoginSocket
					? { appLogin: { socket: this.deps.appLoginSocket } }
					: {}),
				sleep: this.deps.sleep?.(),
				otherNeods,
				panelOrigins: this.panelOrigins(settings.names),
				issuer: this.deps.issuer,
				acmeCa: this.deps.acmeCa,
				tokenFile: this.tokenFile,
				adminSocket: this.deps.adminSocket ?? GATEWAY_DEFAULTS.adminSocket,
				storageRoot: this.deps.storageRoot ?? GATEWAY_DEFAULTS.storageRoot,
				tunnel: this.tunnel(),
				...(this.deps.unlockCertificate ? { unlockCertificate: true } : {}),
			});
			assertNoPlaceholders(
				config,
				caddyPlaceholders(
					this.tokenFile,
					this.deps.svcAuthSocket,
					this.deps.appLoginSocket,
				),
			);
			const hash = createHash("sha256")
				.update(canonicalJson(config))
				.digest("hex");
			if (!force && hash === this.lastHash) {
				this.applied = listen;
				loaded();
				// what an attempt since then could not do is done: Caddy has this configuration
				if (this.lastApply && !this.lastApply.ok) {
					record(true, null);
					void this.emit();
				}
				this.appliedMarks = JSON.stringify([...otherNeods]);
				return { ok: true, changed: false, message: null };
			}
			// until this one is confirmed neod does not know what Caddy has: after a failed or lost answer it loads again
			this.lastHash = null;
			await this.load(config, force);
			const running = await this.deps.caddy.config();
			if (canonicalJson(running) !== canonicalJson(config)) {
				record(false, "Caddy did not keep the configuration it was given");
				void this.emit();
				return {
					ok: false,
					changed: true,
					message: "Caddy did not keep the configuration it was given",
				};
			}
			this.lastHash = hash;
			this.applied = listen;
			this.appliedMarks = JSON.stringify([...otherNeods]);
			loaded();
			if (this.pendingSince === null) this.pendingSince = at;
			record(true, null);
			try {
				this.deps.onLoaded?.();
			} catch {
				// a hook of the state lock never fails an apply
			}
			void this.probeNow().catch(() => undefined);
			void this.emit();
			return { ok: true, changed: true, message: null };
		} catch (error) {
			const message =
				error instanceof NeoError
					? error.message
					: "The gateway could not be configured";
			if (!(error instanceof NeoError))
				this.deps.log?.error(
					{ name: error instanceof Error ? error.name : "unknown" },
					"gateway apply failed",
				);
			record(false, message);
			void this.emit();
			return { ok: false, changed: false, message };
		}
	}

	/** POST /load; Caddy not running is started once through systemd (polkit allows neo that unit) and the load retried. */
	private async load(config: CaddyConfig, force: boolean): Promise<void> {
		try {
			await this.deps.caddy.load(config, { force });
		} catch (error) {
			if (!(error instanceof NeoError) || error.code !== "UNAVAILABLE")
				throw error;
			try {
				if (!(await this.deps.units.isActive("neo-caddy.service")))
					await this.deps.units.start("neo-caddy.service");
			} catch {
				throw error;
			}
			for (let i = 0; i < 10; i++) {
				try {
					await this.deps.caddy.ping();
					break;
				} catch {
					await wait(500);
				}
			}
			await this.deps.caddy.load(config, { force });
		}
	}

	// ---- configure ------------------------------------------------------------------------------

	private cloudflare() {
		return {
			api: this.deps.cloudflare?.api ?? CLOUDFLARE_API,
			fetch: this.deps.cloudflare?.fetch,
		};
	}

	async checkToken(input: {
		base: string;
		token: string;
	}): Promise<{ zone: string }> {
		const parsed = GatewayNames.shape.base.safeParse(input.base);
		const token = CloudflareToken.safeParse(input.token);
		if (!parsed.success || !token.success)
			throw new NeoError(
				"INVALID",
				"Enter your domain and a Cloudflare API token",
			);
		const { zone } = await checkCloudflareToken(
			token.data,
			parsed.data,
			this.cloudflare(),
		);
		return { zone };
	}

	async configure(input: {
		names: GatewayNames;
		token?: string;
	}): Promise<GatewayStatus> {
		const names = GatewayNames.safeParse(input.names);
		if (!names.success)
			throw new NeoError(
				"INVALID",
				names.error.issues[0]?.message ?? "Those names are not valid",
			);
		// A rename drops the origin the open page was loaded from and the certificate the lock was proven with; while the
		// plain address is closed the owner would be locked out. The same names with a new token stay allowed. Checked
		// here to refuse early, and again on the fresh row right before saving (the lock can change while Cloudflare
		// is asked).
		const renamed = (s: GatewaySettings) =>
			s.names === null ||
			s.names.base !== names.data.base ||
			s.names.sub !== names.data.sub;
		const assertNotLockedOut = (s: GatewaySettings) => {
			if (s.locked && s.names !== null && renamed(s))
				throw new NeoError(
					"CONFLICT",
					"The panel is closed on the plain address, so the names cannot change now; open the plain address again first (sudo neo gateway unlock)",
				);
		};
		const settings = this.settings();
		assertNotLockedOut(settings);
		let token = settings.token;
		let tokenToWrite: string | null = null;
		if (input.token !== undefined) {
			const checked = CloudflareToken.safeParse(input.token);
			if (!checked.success)
				throw new NeoError("INVALID", "That is not a Cloudflare API token");
			const { zone, zoneId } = await checkCloudflareToken(
				checked.data,
				names.data.base,
				{
					...this.cloudflare(),
					sub: names.data.sub,
				},
			);
			tokenToWrite = checked.data;
			token = {
				last4: last4(checked.data),
				zone,
				zoneId,
				verifiedAt: this.clock(),
			};
		} else if (!token) {
			throw new NeoError(
				"INVALID",
				"A Cloudflare token is needed the first time",
			);
		} else if (
			names.data.base !== token.zone &&
			!names.data.base.endsWith(`.${token.zone}`)
		) {
			throw new NeoError(
				"INVALID",
				`The saved token belongs to the zone ${token.zone}; enter a token for ${names.data.base}`,
			);
		}
		// n-3: the row is read again, nothing is awaited from here to the save, and only the fields this call owns are
		// written onto it, so a lock set or lifted meanwhile (the CLI runs in its own process) survives.
		const fresh = this.settings();
		assertNotLockedOut(fresh);
		const namesChanged = renamed(fresh);
		if (tokenToWrite !== null) writeTokenFile(this.tokenFile, tokenToWrite);
		const tokenWritten = tokenToWrite !== null;
		this.save({
			...fresh,
			names: names.data,
			token,
			issuer: this.deps.issuer,
			acmeCa: this.deps.acmeCa,
		});
		if (namesChanged) {
			this.lastProbe = null;
			this.pendingSince = null;
		}
		await this.apply({ force: tokenWritten });
		return this.status();
	}

	async renew(): Promise<void> {
		if (!this.names())
			throw new NeoError("UNAVAILABLE", "Set up the gateway first");
		const result = await this.apply({ force: true });
		if (!result.ok)
			throw new NeoError(
				"UNAVAILABLE",
				result.message ?? "The gateway could not reload",
			);
	}

	async publicWildcard(ip: string | null): Promise<void> {
		const settings = this.settings();
		if (!settings.names || !settings.token)
			throw new NeoError(
				"CONFLICT",
				"Set up the names and a Cloudflare token first",
			);
		const token = readTokenFile(this.tokenFile);
		if (!token)
			throw new NeoError(
				"CONFLICT",
				"The Cloudflare token is missing; enter it again in Settings > Network",
			);
		const name = `*.${settings.names.sub}.${settings.names.base}`;
		if (ip === null)
			await deleteWildcardRecord(token, settings.token.zoneId, name, {
				...this.cloudflare(),
			});
		else
			await upsertWildcardRecord(token, settings.token.zoneId, name, ip, {
				...this.cloudflare(),
			});
	}

	async disable(): Promise<void> {
		const settings = this.settings();
		if (settings.locked)
			throw new NeoError(
				"CONFLICT",
				"The panel is closed on the plain address; open the plain address again first (sudo neo gateway unlock)",
			);
		// The names go, the token stays: switching it on again needs the names only.
		this.save({ ...settings, names: null });
		this.lastHash = null;
		this.lastProbe = null;
		this.pendingSince = null;
		this.loadedAuths = new Map();
		// Back to the bootstrap: the admin socket and nothing that listens.
		await this.load(
			{
				admin: {
					listen: this.deps.adminSocket ?? GATEWAY_DEFAULTS.adminSocket,
					config: { persist: true },
				},
			},
			true,
		);
		this.lastApply = { at: this.clock(), ok: true, message: null };
		void this.emit();
	}

	/** Forgets the token completely (file and setting). */
	forgetToken(): void {
		removeTokenFile(this.tokenFile);
		this.save({ ...this.settings(), token: null });
	}

	// ---- status ---------------------------------------------------------------------------------

	private certificate(settings: GatewaySettings): GatewayStatus["certificate"] {
		const none = (state: CertificateState, message: string | null) => ({
			state,
			issuer: null,
			notAfter: null,
			message,
		});
		if (!settings.names) return none("none", null);
		const now = this.clock();
		const probe = this.lastProbe?.probe ?? null;
		if (probe && coversName(probe.sans, panelHost(settings.names))) {
			const left = probe.notAfter - now;
			if (left <= 0)
				return {
					state: "failed",
					issuer: probe.issuer,
					notAfter: probe.notAfter,
					message: "The certificate has expired; press Renew",
				};
			// Caddy's own CA issues certificates for 12 hours and renews them by itself: "expiring" means the last hour.
			const warnBefore =
				this.deps.issuer === "internal"
					? 3_600_000
					: GATEWAY_DEFAULTS.expiringDays * 86_400_000;
			if (left < warnBefore)
				return {
					state: "expiring",
					issuer: probe.issuer,
					notAfter: probe.notAfter,
					message: null,
				};
			return {
				state: "valid",
				issuer: probe.issuer,
				notAfter: probe.notAfter,
				message: null,
			};
		}
		if (
			this.pendingSince !== null &&
			now - this.pendingSince > GATEWAY_DEFAULTS.pendingFailAfterMs
		)
			return none(
				"failed",
				"No certificate yet; check sudo journalctl -u neo-caddy",
			);
		return none(
			"pending",
			"Waiting for the certificate (the first one can take a few minutes)",
		);
	}

	async status(): Promise<GatewayStatus> {
		const settings = this.settings();
		let running = false;
		let version: string | null = null;
		try {
			version = (await this.deps.caddy.ping()).version;
			running = true;
		} catch {
			// not running: an answer
		}
		const listen = await this.listen();
		return {
			configured: settings.names !== null,
			names: settings.names,
			panelUrl: settings.names ? panelOrigin(settings.names) : null,
			acmeCa: this.deps.acmeCa,
			panelOrigins: this.framePanelOrigins(),
			issuer: this.deps.issuer,
			caddy: { running, version, lastApply: this.lastApply },
			certificate: this.certificate(settings),
			token: {
				set: settings.token !== null && existsSync(this.tokenFile),
				last4: settings.token?.last4 ?? null,
				zone: settings.token?.zone ?? null,
				verifiedAt: settings.token?.verifiedAt ?? null,
			},
			listen: { lan: listen.lan, tailscale: listen.tailscale },
			locked: settings.locked,
		};
	}

	onChange(listener: (status: GatewayStatus) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private async emit(): Promise<void> {
		if (this.listeners.size === 0) return;
		try {
			const status = await this.status();
			for (const listener of this.listeners) listener(status);
		} catch {
			// a status that cannot be built is not sent
		}
	}

	// ---- certificate probe and address watch -----------------------------------------------------

	private async probeNow(): Promise<void> {
		if (this.stopped) return;
		const settings = this.settings();
		const address = this.applied?.lan ?? this.applied?.tailscale ?? null;
		if (!settings.names || !address) return;
		const probe = await (this.deps.probe ?? ((a, n) => probeCertificate(a, n)))(
			address,
			panelHost(settings.names),
		).catch(() => null);
		if (this.stopped) return;
		this.lastProbe = { at: this.clock(), probe };
		void this.emit();
		// While there is no certificate yet, look again soon: the first issuance takes seconds (internal CA) to minutes
		// (Let's Encrypt), and the 5 minute rhythm would show "pending" long after it is there.
		if (this.retry) clearTimeout(this.retry);
		this.retry = undefined;
		if (!probe || !coversName(probe.sans, panelHost(settings.names))) {
			this.retry = setTimeout(
				() => void this.probeNow().catch(() => undefined),
				this.deps.pendingProbeMs ?? GATEWAY_DEFAULTS.pendingProbeMs,
			);
			this.retry.unref();
		}
	}

	private async checkAddresses(): Promise<void> {
		if (!this.names()) return;
		// A load that failed is tried again here: what changed stays closed until Caddy has the configuration. What a route
		// was built for can also change with nothing to tell the gateway (the command line, a public name's passes), so
		// while routes say it the configuration is compared each time; apply() loads only what differs.
		if (this.applyFailed() || this.deps.audienceOf) await this.apply();
		if (!this.applied) return;
		const now = await this.listen();
		const before = this.applied;
		if (
			now.lan !== before.lan ||
			now.tailscale !== before.tailscale ||
			now.lanCidr !== before.lanCidr
		)
			await this.apply();
		// `neo gateway other-neod` writes the database only: what it marked or unmarked is put in place here
		const marks = otherNeodsOf(this.db, this.store.list());
		if (JSON.stringify([...marks]) !== this.appliedMarks) await this.apply();
		// A custom app's address can become one of this host's, or land in a new Docker network: re-check them too.
		await this.recheckApps();
	}

	async start(): Promise<void> {
		this.stopped = false;
		if (this.names()) {
			const result = await this.apply();
			if (!result.ok)
				this.deps.log?.warn(
					{},
					`gateway not applied at start: ${plainLine(result.message ?? "")}`,
				);
		}
		const every = (fn: () => Promise<void>, ms: number) => {
			const handle = setInterval(() => void fn().catch(() => undefined), ms);
			handle.unref();
			this.intervals.push(handle);
		};
		every(
			() => this.checkAddresses(),
			this.deps.addressPollMs ?? GATEWAY_DEFAULTS.addressPollMs,
		);
		every(
			() => this.probeNow(),
			this.deps.probeEveryMs ?? GATEWAY_DEFAULTS.probeEveryMs,
		);
	}

	stop(): void {
		this.stopped = true;
		for (const handle of this.intervals) clearInterval(handle);
		this.intervals = [];
		if (this.retry) clearTimeout(this.retry);
		this.retry = undefined;
		if (this.timer) clearTimeout(this.timer);
		this.timer = undefined;
	}
}

/** Whether a connection to the upstream (an address and port, or a unix socket) opens. */
function tcpCheck(
	target: { host: string; port: number } | { path: string },
): Promise<RouteCheck["upstream"]> {
	return new Promise((resolve) => {
		const socket = connect({ ...target, timeout: 3_000 });
		const done = (value: RouteCheck["upstream"]) => {
			socket.destroy();
			resolve(value);
		};
		socket.once("connect", () => done("ok"));
		socket.once("timeout", () => done("timeout"));
		socket.once("error", (error) =>
			done(
				(error as NodeJS.ErrnoException).code === "ETIMEDOUT"
					? "timeout"
					: "refused",
			),
		);
	});
}

/** One GET through the gateway for a name: the status and the certificate that was served. */
function defaultGatewayRequest(
	address: string,
	host: string,
): Promise<{ status: number; sans: string[]; notAfter: number } | null> {
	return new Promise((resolve) => {
		const req = httpsRequest(
			{
				host: address,
				port: 443,
				servername: host,
				path: "/",
				method: "HEAD",
				headers: { host },
				rejectUnauthorized: false,
				timeout: 5_000,
			},
			(res) => {
				const cert =
					res.socket && "getPeerCertificate" in res.socket
						? (res.socket as import("node:tls").TLSSocket).getPeerCertificate()
						: null;
				const sans = (cert?.subjectaltname ?? "")
					.split(",")
					.map((p) => p.trim())
					.filter((p) => p.startsWith("DNS:"))
					.map((p) => p.slice(4));
				res.resume();
				resolve({
					status: res.statusCode ?? 0,
					sans,
					notAfter: cert?.valid_to ? Date.parse(cert.valid_to) : 0,
				});
			},
		);
		req.once("timeout", () => {
			req.destroy();
			resolve(null);
		});
		req.once("error", () => resolve(null));
		req.end();
	});
}

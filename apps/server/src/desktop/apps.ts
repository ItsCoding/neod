import { randomBytes } from "node:crypto";
import { readdir, readFile, readlink } from "node:fs/promises";
import { isIP, connect as netConnect } from "node:net";
import { join } from "node:path";
import * as tls from "node:tls";
import { connect as tlsConnect } from "node:tls";
import {
	type ComposeService,
	classifyUrl,
	DEFAULT_APP_ICON,
	DesktopApp,
	type DesktopAppCheckResult,
	type DesktopAppCreateInput,
	type DesktopAppRouteInput,
	type DesktopAppUpdateInput,
	type DesktopCandidate,
	type DesktopSources,
	type GatewayRoute,
	internalUrl,
	isUnixUpstream,
	NeoError,
	type PublicHostname,
	type UrlClass,
	type UrlContext,
	WEB_PORTS,
	zoneOf,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { homePlace, toldOpening } from "../app-login/told.js";
import type { Db } from "../db/open.js";
import { desktopApp, publicHostname, stackExposure } from "../db/schema.js";
import {
	type AllowOpening,
	assertOpeningAllowed,
	assertStaysProtected,
	protectedBy,
	together,
} from "../gateway/routes.js";
import { type GatewayService, NotLiveError } from "../gateway/service.js";
import type { StackRow } from "../stacks/store.js";
import type { AppTargets, ResolvedAppTarget } from "./app-target.js";

// The owner's own apps (spec 9.5, 9.11). A row is a title, an address and an icon. When the address is a device on the home
// network the app can be routed through neo: a gateway route `<label>.<zone>` with owner kind `app`. Everything the server
// does with such an address is SSRF-relevant (Caddy and neo's probes dial it), so the order is fixed: classify, resolve and
// check the target (`AppTargets`), put the route (the gateway's policy checks the pinned address again), and only then write
// the row. A refused target writes nothing.

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const newAppId = (): string =>
	Array.from(randomBytes(12), (b) => ID_ALPHABET[b % ID_ALPHABET.length]).join(
		"",
	);

/** What a probe of the pinned target saw. */
export type TargetProbe = Pick<DesktopAppCheckResult, "tcp" | "certificate">;

/**
 * The name an https device's certificate must be valid for: the host name the owner typed, or none when an IP was typed
 * (then the certificate is verified against the IP). The route sends it to Caddy as `tls.server_name`, and `probeTarget`
 * verifies for the same name, so "trusted" in the dialog means the route will work.
 */
export function upstreamServerName(
	target: Pick<ResolvedAppTarget, "scheme" | "hostname">,
): string | undefined {
	return target.scheme === "https" && isIP(target.hostname) === 0
		? target.hostname
		: undefined;
}

/** The files Go (and so Caddy) reads the operating system's roots from on Linux, in its order; the first one that exists counts. */
export const SYSTEM_CA_BUNDLES: readonly string[] = [
	"/etc/ssl/certs/ca-certificates.crt",
	"/etc/pki/tls/certs/ca-bundle.crt",
	"/etc/ssl/ca-bundle.pem",
	"/etc/pki/tls/cacert.pem",
	"/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem",
	"/etc/ssl/cert.pem",
];
/** The directories Go also reads (every certificate file in them), after the bundle. */
export const SYSTEM_CA_DIRS: readonly string[] = [
	"/etc/ssl/certs",
	"/etc/pki/tls/certs",
];

const readText = (file: string) => readFile(file, "utf8").catch(() => null);

/**
 * The roots a certificate is checked against, the way Caddy checks it: Go on Linux trusts the operating system's store and
 * nothing else, so the probe does too (Node's own bundled roots would call "trusted" a certificate Caddy answers with a
 * 502). The store is the first bundle file that exists plus every certificate file in the system directories (a CA copied
 * into `/etc/ssl/certs` without `update-ca-certificates` counts for Go as well), read on every call: Node's
 * `getCACertificates("system")` reads the store once per process, so a CA installed after neo started would stay unknown.
 * Only where the host has no store at all (a development machine) Node's roots are the fallback. Note that Caddy itself
 * reads the store once, when it starts: a CA installed since needs `systemctl restart neo-caddy` before the route works,
 * which the dialog says. `source`, `files` and `dirs` are injectable for tests.
 */
export async function trustedRoots(
	source: Pick<typeof tls, "rootCertificates"> & {
		getCACertificates?: (type: "system") => string[];
	} = tls,
	files: readonly string[] = SYSTEM_CA_BUNDLES,
	dirs: readonly string[] = SYSTEM_CA_DIRS,
): Promise<string[]> {
	const system: string[] = [];
	let bundle: string | null = null;
	for (const file of files) {
		const text = await readText(file);
		if (text === null) continue;
		system.push(text);
		bundle = file;
		break;
	}
	for (const dir of dirs) {
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			const path = join(dir, entry.name);
			if (path === bundle) continue;
			if (entry.isSymbolicLink()) {
				// like Go: a link to a file of the same directory (the hashed names) is the same certificate
				const target = await readlink(path).catch(() => "");
				if (target === "" || !target.includes("/")) continue;
			} else if (!entry.isFile()) continue;
			const text = await readText(path);
			if (text?.includes("BEGIN CERTIFICATE")) system.push(text);
		}
	}
	if (system.length > 0) return system;
	let fallback: string[] = [];
	try {
		fallback = source.getCACertificates?.("system") ?? [];
	} catch {
		// no store to read: the bundled roots below still apply
	}
	return [...new Set([...source.rootCertificates, ...fallback])];
}

/**
 * Looks at the device, dialling only the pinned, already checked address: a TCP connect, and for https a TLS handshake
 * that verifies the certificate the way Caddy will (`untrusted` is what makes the dialog suggest "Accept a self-signed
 * certificate"). `ca` replaces the trusted roots (tests).
 */
export async function probeTarget(
	target: ResolvedAppTarget,
	timeoutMs = 3000,
	ca?: string | Buffer,
): Promise<TargetProbe> {
	const tcp = await new Promise<TargetProbe["tcp"]>((resolve) => {
		const socket = netConnect({
			host: target.ip,
			port: target.port,
			timeout: timeoutMs,
		});
		const done = (value: TargetProbe["tcp"]) => {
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
	if (target.scheme !== "https") return { tcp, certificate: null };
	if (tcp !== "ok") return { tcp, certificate: "unknown" };
	const roots = ca ?? (await trustedRoots());
	const certificate = await new Promise<"trusted" | "untrusted" | "unknown">(
		(resolve) => {
			// Node verifies against `servername` when it is given and against `host` (the pinned IP) otherwise: exactly the
			// choice Caddy makes with and without `tls.server_name`.
			const socket = tlsConnect({
				host: target.ip,
				port: target.port,
				servername: upstreamServerName(target),
				rejectUnauthorized: true,
				ca: roots,
				timeout: timeoutMs,
			});
			const done = (value: "trusted" | "untrusted" | "unknown") => {
				socket.destroy();
				resolve(value);
			};
			socket.once("secureConnect", () => done("trusted"));
			socket.once("timeout", () => done("unknown"));
			socket.once("error", (error) => {
				const code = (error as NodeJS.ErrnoException).code ?? "";
				done(
					/CERT|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_TLS_CERT|HOSTNAME_MISMATCH/.test(
						code,
					)
						? "untrusted"
						: "unknown",
				);
			});
		},
	);
	return { tcp, certificate };
}

export interface DesktopAppsDeps {
	db: Db;
	clock: () => number;
	/** Absent: the app list works, routing and the zone-based classification do not. */
	gateway?: GatewayService;
	targets?: AppTargets;
	/** The stacks: public names, direct ports and candidates. */
	stacks?: {
		list(): StackRow[];
		/** The compose services of a stack (for the candidates). */
		services(name: string): Promise<ComposeService[]>;
	};
	lanIp?: () => string | null;
	/** Replaces the dial of the target check (tests). */
	probe?: (target: ResolvedAppTarget) => Promise<TargetProbe>;
	newId?: () => string;
	log?: { warn(o: object, m: string): void };
}

export interface RequestContext {
	/** The panel origin the request came from, so an address of neo itself is recognised even without a gateway. */
	origin?: string | undefined;
}

type Row = typeof desktopApp.$inferSelect;

export class DesktopApps {
	/** Ids whose route is being put before the row exists (the orphan sweep must not remove them). */
	private readonly creating = new Set<string>();

	constructor(private readonly d: DesktopAppsDeps) {}

	// ---- reading ----

	private rows(): Row[] {
		return this.d.db.select().from(desktopApp).all();
	}

	/** The route of a row, read through the stored `route_id` (and only if that route is owned by this very app). */
	private routeOf(row: Row): GatewayRoute | undefined {
		if (!row.routeId) return undefined;
		return this.d.gateway
			?.routes()
			.find(
				(r) =>
					r.id === row.routeId &&
					r.owner.kind === "app" &&
					r.owner.id === row.id,
			);
	}

	private rowOf(id: string): Row {
		const row = this.d.db
			.select()
			.from(desktopApp)
			.where(eq(desktopApp.id, id))
			.get();
		if (!row) throw new NeoError("NOT_FOUND", "No such app");
		return row;
	}

	/**
	 * The route of an app lives in the gateway. Without the gateway service it can be neither seen nor removed, so a change
	 * that would remove or re-point it is refused instead of leaving it behind, open and invisible.
	 */
	private requireGatewayForRoute(row: Row): void {
		if (row.routeId && !this.d.gateway)
			throw new NeoError(
				"UNAVAILABLE",
				"This app is routed through neod, which needs the gateway (Settings > Network)",
			);
	}

	/**
	 * Removes the routes of owner kind `app` that have no app row (a crash between the route and the row, or a row removed
	 * by other means). They would be served by Caddy with nothing in the UI to remove them. Apps being created right now
	 * are left alone. A route whose app exists but whose row does not point at it (a crash between adding a route to an
	 * app and writing the row) is linked again, so the UI shows it. The row and the in-flight set are read right before each
	 * decision, not once: a removal awaits Caddy, and an app can be created meanwhile.
	 */
	async sweepOrphans(): Promise<void> {
		const gateway = this.d.gateway;
		if (!gateway) return;
		for (const route of gateway.routes()) {
			if (route.owner.kind !== "app") continue;
			const id = route.owner.id;
			if (this.creating.has(id)) continue;
			const row = this.d.db
				.select()
				.from(desktopApp)
				.where(eq(desktopApp.id, id))
				.get();
			if (row) {
				// The snapshot of routes is older than the awaits above: link only a route that still exists.
				if (
					row.routeId !== route.id &&
					gateway.routes().some((r) => r.id === route.id)
				)
					this.d.db
						.update(desktopApp)
						.set({ routeId: route.id })
						.where(eq(desktopApp.id, id))
						.run();
				continue;
			}
			try {
				await gateway.removeRoute(route.owner);
				this.d.log?.warn(
					{ id: route.owner.id },
					"removed an orphaned app route",
				);
			} catch (error) {
				this.d.log?.warn(
					{ id: route.owner.id, error: String(error) },
					"could not remove an orphaned app route",
				);
			}
		}
	}

	private view(row: Row): DesktopApp | null {
		const found = this.routeOf(row);
		// A custom app's route is always an address and port (the gateway refuses a unix socket for this kind).
		const tcp =
			found && !isUnixUpstream(found.upstream) ? found.upstream : null;
		const route = tcp ? found : undefined;
		const names = this.d.gateway?.names() ?? null;
		const disabled = route
			? (this.d.gateway?.disabledRoutes().find((x) => x.routeId === route.id)
					?.reason ?? null)
			: null;
		const parsed = DesktopApp.safeParse({
			id: row.id,
			title: row.title,
			url: row.url,
			icon: row.icon,
			route:
				route && tcp
					? {
							routeId: route.id,
							label: route.label,
							origin: names ? internalUrl(route.label, names) : "",
							auth: route.auth,
							access: route.access,
							tlsInsecure: tcp.tlsInsecure,
							ip: tcp.host,
							port: tcp.port,
							scheme: tcp.scheme,
							disabled,
						}
					: null,
			createdAt: row.createdAt,
			updatedAt: row.updatedAt,
		});
		// A row that no longer validates is left out of the list, not shown half-broken.
		if (!parsed.success) {
			this.d.log?.warn({ id: row.id }, "a custom app row does not validate");
			return null;
		}
		return parsed.data;
	}

	list(): DesktopApp[] {
		return this.rows()
			.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
			.map((row) => this.view(row))
			.filter((app): app is DesktopApp => app !== null);
	}

	get(id: string): DesktopApp {
		const row = this.d.db
			.select()
			.from(desktopApp)
			.where(eq(desktopApp.id, id))
			.get();
		const view = row ? this.view(row) : null;
		if (!view) throw new NeoError("NOT_FOUND", "No such app");
		return view;
	}

	/** The title of a custom app (the attention item names it); undefined when the app is gone. */
	titleOf(id: string): string | undefined {
		return this.d.db
			.select({ title: desktopApp.title })
			.from(desktopApp)
			.where(eq(desktopApp.id, id))
			.get()?.title;
	}

	// ---- the address ----

	private urlContext(request: RequestContext): UrlContext {
		const gateway = this.d.gateway;
		const names = gateway?.names() ?? null;
		const panelOrigins = [
			...(gateway?.framePanelOrigins() ?? []),
			...(request.origin ? [request.origin] : []),
		];
		return {
			zone: names ? zoneOf(names) : null,
			panelOrigins,
			routes: (gateway?.routes() ?? [])
				.filter((r) => r.owner.kind !== "panel")
				.map((r) => ({ routeId: r.id, label: r.label })),
		};
	}

	/**
	 * The shared classifier with the live picture of the gateway. A refused address, neo itself and an address that is
	 * already an app of neo are errors for a route; a shortcut to a neo address is allowed (it opens as that service).
	 */
	classify(url: string, request: RequestContext): UrlClass {
		const cls = classifyUrl(url, this.urlContext(request));
		if (cls.kind === "refused") throw new NeoError("INVALID", cls.message);
		if (cls.kind === "panel")
			throw new NeoError("INVALID", "That is neod itself");
		return cls;
	}

	/** Whether this input needs the routing check (a signed-in session): it publishes or re-points a LAN device. */
	updateNeedsRouting(input: DesktopAppUpdateInput): boolean {
		if (input.route) return true;
		if (input.route === null) return false;
		if (input.url === undefined) return false;
		const existing = this.get(input.id);
		return this.rowOf(input.id).routeId !== null && existing.url !== input.url;
	}

	private requireGateway(): { gateway: GatewayService; targets: AppTargets } {
		const { gateway, targets } = this.d;
		if (!gateway || !targets)
			throw new NeoError(
				"UNAVAILABLE",
				"Routing an app through neod needs the gateway (Settings > Network)",
			);
		if (!gateway.names())
			throw new NeoError(
				"UNAVAILABLE",
				"Set up the gateway first (Settings > Network)",
			);
		return { gateway, targets };
	}

	/** Looks at the address a route would point at, without storing anything. */
	async check(
		url: string,
		request: RequestContext,
	): Promise<DesktopAppCheckResult> {
		const { targets } = this.requireGateway();
		const cls = this.classify(url, request);
		if (cls.kind === "service")
			throw new NeoError("INVALID", "That address is already an app of neod");
		const target = await targets.resolve(url);
		const probe = await (this.d.probe ?? probeTarget)(target);
		return {
			ip: target.ip,
			port: target.port,
			scheme: target.scheme,
			hostname: target.hostname,
			resolved: target.resolved,
			tcp: probe.tcp,
			certificate: probe.certificate,
		};
	}

	/** Resolves the address, checks it and puts the route (the gateway runs the owner's policy on the pinned address too). */
	private async putRoute(
		id: string,
		url: string,
		route: DesktopAppRouteInput,
		request: RequestContext,
		keepAuth: boolean,
		allow?: AllowOpening,
		/** The app was given another origin: what its address leads to is another app. */
		elsewhere = false,
	): Promise<GatewayRoute> {
		const { gateway, targets } = this.requireGateway();
		const cls = this.classify(url, request);
		if (cls.kind === "service")
			throw new NeoError("INVALID", "That address is already an app of neod");
		const target = await targets.resolve(url);
		const serverName = upstreamServerName(target);
		if (route.auth === "none")
			this.assertNotBeside(id, { host: target.ip, port: target.port }, allow);
		return gateway.putRoute({
			owner: { kind: "app", id },
			label: route.label,
			upstream: {
				host: target.ip,
				port: target.port,
				scheme: target.scheme,
				tlsInsecure: target.scheme === "https" && route.tlsInsecure,
				// Caddy dials the pinned IP and verifies the certificate for the name that was typed.
				...(serverName ? { serverName } : {}),
			},
			access: route.access,
			// A route that exists keeps its choice here; a change goes through `setRouteAuth` (narrowing must be applied).
			...(keepAuth ? {} : { auth: route.auth }),
			...(elsewhere ? { elsewhere: true } : {}),
			// a sign-in that lets guests in takes the owner's step, as beside an open way
			...(allow ? { allow } : {}),
		});
	}

	/**
	 * A route that was stored but is not live yet counts as put: the app keeps it, and the caller hands the error on once
	 * the rest is stored.
	 */
	private async kept(
		put: Promise<GatewayRoute>,
	): Promise<{ route: GatewayRoute; notLive: NotLiveError | null }> {
		try {
			return { route: await put, notLive: null };
		} catch (error) {
			if (!(error instanceof NotLiveError)) throw error;
			return { route: error.route, notLive: error };
		}
	}

	/** A second way without sign-in to what a `login` address leads to takes the owner's password step. */
	private assertNotBeside(
		id: string,
		to: { host: string; port: number },
		allow: AllowOpening | undefined,
	): void {
		const routes = this.requireGateway().gateway.routes();
		const owner = { kind: "app" as const, id };
		const existing = routes.find(
			(r) => r.owner.kind === "app" && r.owner.id === id,
		);
		// an app that already is open to the same address opens nothing new
		if (
			existing?.auth === "none" &&
			"host" in existing.upstream &&
			existing.upstream.host === to.host &&
			existing.upstream.port === to.port
		)
			return;
		const upstream = { ...to, scheme: "http" as const, tlsInsecure: false };
		const nameless = toldOpening(
			this.d.db,
			routes,
			homePlace(this.d.db, { owner, upstream }),
			"this address",
			{ owner },
		);
		const beside = protectedBy(routes, owner, upstream);
		const found = beside
			? {
					what: `${beside.label} asks for sign-in with neod, and this address would reach it without that`,
					label: beside.label,
				}
			: null;
		// the one password covers both sentences
		const [first, ...rest] = [found, nameless].filter((o) => o !== null);
		assertOpeningAllowed(first ? together([first, ...rest]) : null, allow);
	}

	// ---- changes ----

	async create(
		input: DesktopAppCreateInput,
		request: RequestContext,
		{ allow }: { allow?: AllowOpening } = {},
	): Promise<DesktopApp> {
		const cls = this.classify(input.url, request);
		if (input.route && cls.kind === "service")
			throw new NeoError("INVALID", "That address is already an app of neod");
		const id = (this.d.newId ?? newAppId)();
		let route: GatewayRoute | undefined;
		// Until the row exists the route has no app: the orphan sweep must not take it away meanwhile.
		this.creating.add(id);
		let notLive: NotLiveError | null = null;
		try {
			if (input.route)
				({ route, notLive } = await this.kept(
					this.putRoute(id, input.url, input.route, request, false, allow),
				));
			const now = this.d.clock();
			try {
				this.d.db
					.insert(desktopApp)
					.values({
						id,
						title: input.title,
						url: input.url,
						icon: input.icon ?? DEFAULT_APP_ICON,
						routeId: route?.id ?? null,
						createdAt: now,
						updatedAt: now,
					})
					.run();
			} catch (error) {
				// A route without an app would stay in the gateway with nobody to delete it.
				if (route) await this.d.gateway?.removeRoute({ kind: "app", id });
				throw error;
			}
		} finally {
			this.creating.delete(id);
		}
		if (notLive) throw notLive;
		return this.get(id);
	}

	async update(
		input: DesktopAppUpdateInput,
		request: RequestContext,
		{ allow }: { allow?: AllowOpening } = {},
	): Promise<DesktopApp> {
		const existing = this.get(input.id);
		const row = this.rowOf(input.id);
		const url = input.url ?? existing.url;
		const urlChanged = url !== existing.url;
		if (urlChanged) this.classify(url, request);
		const elsewhere =
			urlChanged && new URL(url).origin !== new URL(existing.url).origin;
		// Before anything is stored: the route's access is applied last, and its refusal must not leave half a save.
		if (input.route && existing.route)
			assertStaysProtected(existing.route.auth, input.route.auth);
		// Taking the address away, or to another place, leaves what it protected to whoever adds an address next.
		if (existing.route?.auth === "login" && (input.route === null || elsewhere))
			assertOpeningAllowed(
				{
					what: `${existing.route.label} asks for sign-in with neod, and an address made after this change would be open`,
					label: existing.route.label,
				},
				allow,
			);
		// Without the gateway a routed app can neither be unrouted nor re-pointed: its route would stay behind.
		if (input.route === null || urlChanged) this.requireGatewayForRoute(row);
		let routeId = row.routeId;
		const gateway = this.d.gateway;
		let narrowTo: GatewayRoute["auth"] | null = null;
		let notLive: NotLiveError | null = null;
		if (input.route) {
			// A new route, or a change of name, access, certificate handling or address.
			// Narrowing goes in with the put: a new upstream or name is never served openly for even a moment. Widening is
			// applied last (`narrowTo`), so a put that fails never leaves the route wider than it was.
			const narrowing =
				existing.route !== null &&
				(input.route.auth === "login" ||
					(existing.route.auth === "none" && input.route.auth === "neo"));
			const keepAuth = existing.route !== null && !narrowing;
			const put = await this.kept(
				this.putRoute(
					existing.id,
					url,
					input.route,
					request,
					keepAuth,
					allow,
					elsewhere,
				),
			);
			notLive = put.notLive;
			routeId = put.route.id;
			if (existing.route && existing.route.auth !== input.route.auth)
				narrowTo = input.route.auth;
		} else if (input.route === undefined && existing.route && urlChanged) {
			// The address moved: the route is pinned to the new one under its own name and choices.
			const put = await this.kept(
				this.putRoute(
					existing.id,
					url,
					{
						label: existing.route.label,
						auth: existing.route.auth,
						access: existing.route.access,
						tlsInsecure: existing.route.tlsInsecure,
					},
					request,
					true,
					allow,
					elsewhere,
				),
			);
			notLive = put.notLive;
			routeId = put.route.id;
		}
		// The route goes first: if it cannot be removed the row keeps pointing at it and nothing is left behind.
		if (input.route === null && row.routeId)
			await gateway?.removeRoute({ kind: "app", id: existing.id });
		this.d.db
			.update(desktopApp)
			.set({
				title: input.title ?? existing.title,
				url,
				icon: input.icon ?? existing.icon,
				routeId: input.route === null ? null : routeId,
				updatedAt: this.d.clock(),
			})
			.where(eq(desktopApp.id, existing.id))
			.run();
		// Last: a switch to desktop-only that Caddy did not take throws "still open", after everything else is stored.
		if (narrowTo && routeId) await gateway?.setRouteAuth(routeId, narrowTo);
		if (notLive) throw notLive;
		return this.get(existing.id);
	}

	/** Deletes the route first (so the name stops answering), then the row. */
	async delete(
		id: string,
		{ allow }: { allow?: AllowOpening } = {},
	): Promise<DesktopApp> {
		const existing = this.get(id);
		const row = this.rowOf(id);
		this.requireGatewayForRoute(row);
		// nothing would be left to ask when the same app is added again: the step is taken now, as for a machine's address
		if (existing.route?.auth === "login")
			assertOpeningAllowed(
				{
					what: `${existing.route.label} asks for sign-in with neod, and the same app added again would start without it`,
					label: existing.route.label,
					instead: "leave it as it is",
				},
				allow,
			);
		if (row.routeId)
			await this.d.gateway?.removeRoute({ kind: "app", id: existing.id });
		this.d.db.delete(desktopApp).where(eq(desktopApp.id, id)).run();
		return existing;
	}

	/** Resolves the name again and pins the route to what it answers now ("Re-check address"). */
	async recheck(id: string, request: RequestContext): Promise<DesktopApp> {
		const existing = this.get(id);
		this.requireGatewayForRoute(this.rowOf(id));
		if (!existing.route)
			throw new NeoError("INVALID", "This app is not routed through neod");
		await this.putRoute(
			existing.id,
			existing.url,
			{
				label: existing.route.label,
				auth: existing.route.auth,
				access: existing.route.access,
				tlsInsecure: existing.route.tlsInsecure,
			},
			request,
			true,
		);
		// An address that had collided and is fine again comes back at the next gateway check; apply the change now.
		await this.d.gateway?.recheckApps();
		this.d.db
			.update(desktopApp)
			.set({ updatedAt: this.d.clock() })
			.where(eq(desktopApp.id, id))
			.run();
		return this.get(id);
	}

	// ---- detected sources (9.5) ----

	/** What the stacks offer besides gateway routes: public names, direct ports, and services that could get an address. */
	async sources(opts: { candidates?: boolean } = {}): Promise<DesktopSources> {
		const stacks = this.d.stacks;
		if (!stacks) return { publicNames: [], direct: [], candidates: [] };
		// (a stack on another box is not offered yet: its address is that box's)
		const rows = stacks.list().filter((row) => !row.box);
		const byId = new Map(rows.map((row) => [row.id, row]));
		const publicNames = this.d.db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.kind, "stack"))
			.all()
			.flatMap((h) => {
				const stack = h.stackId ? byId.get(h.stackId) : undefined;
				if (!stack) return [];
				const access = h.access as PublicHostname["access"];
				return [
					{
						id: h.id,
						stack: stack.name as DesktopSources["publicNames"][number]["stack"],
						hostname: h.hostname,
						url: `https://${h.hostname}`,
						service: h.service ?? "",
						enabled: h.enabled,
						access:
							access?.mode === "access"
								? ("access" as const)
								: ("public" as const),
					},
				];
			});
		const lanIp = this.d.lanIp?.() ?? null;
		const direct = rows.flatMap((row) =>
			row.direct
				? [
						{
							stackId: row.id,
							stack: row.name as DesktopSources["direct"][number]["stack"],
							service: row.direct.service,
							hostPort: row.direct.hostPort,
							url: lanIp ? `http://${lanIp}:${row.direct.hostPort}` : "",
						},
					]
				: [],
		);
		// A stack is routed when it has any route (whatever the slot) or any internal name (a row, also a switched-off one or
		// one that has no route yet): it already has its address, so it is not offered as a candidate.
		const routed = new Set([
			...(this.d.gateway?.routes() ?? []).flatMap((r) =>
				r.owner.kind === "stack" ? [r.owner.id] : [],
			),
			...this.d.db
				.select({ stackId: stackExposure.stackId })
				.from(stackExposure)
				.all()
				.map((e) => e.stackId),
		]);
		const candidates: DesktopCandidate[] = [];
		if (opts.candidates && this.d.gateway?.names()) {
			for (const row of rows.slice(0, 60)) {
				if (routed.has(row.id) || row.deployedRev === null) continue;
				let services: ComposeService[] = [];
				try {
					services = await stacks.services(row.name);
				} catch {
					continue;
				}
				for (const service of services) {
					if (service.networkMode) continue;
					const port = webPortOf(service);
					if (port !== null)
						candidates.push({
							stack: row.name as DesktopCandidate["stack"],
							service: service.name,
							port,
						});
				}
				if (candidates.length >= 100) break;
			}
		}
		return { publicNames, direct, candidates };
	}
}

/** The first port of a service that is a well-known web port (published or exposed, tcp). */
export function webPortOf(service: ComposeService): number | null {
	const ports = [
		...service.ports
			.filter((p) => p.protocol === "tcp")
			.map((p) => p.container),
		...service.exposes,
	];
	for (const port of ports) if (WEB_PORTS.includes(port)) return port;
	return null;
}

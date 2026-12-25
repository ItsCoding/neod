import {
	type GatewayRoute,
	internalUrl,
	NeoError,
	type OwnerRunState,
	ownerSlotOf,
	type RouteAuth,
	type ServiceApp,
	type ServiceOpenResult,
	type ServiceProbeResult,
} from "@neo/shared";
import { SVC_WELL_KNOWN } from "../gateway/caddy-config.js";
import type { AllowOpening } from "../gateway/routes.js";
import type { GatewayService } from "../gateway/service.js";
import { probeRoute } from "./frame-probe.js";
import type { ServiceGrants } from "./grants.js";
import type { UpstreamGet } from "./icon-resolve.js";
import { DesktopIcons } from "./icons.js";

export interface DesktopServicesDeps {
	gateway: GatewayService;
	grants: ServiceGrants;
	clock: () => number;
	/** Display names of the owners of routes; undefined: the owner is gone. */
	stackName: (id: string) => string | undefined;
	machineName: (uuid: string) => string | undefined;
	/** The title of a custom app that owns a route; the route's label is shown when it is not known. */
	appName?: (id: string) => string | undefined;
	/** The window title of a VS Code server's route ("VS Code (neo)"); undefined: the server is gone, the route is not listed. */
	vscodeName?: (ownerId: string) => string | undefined;
	/** A stack keeps its choice in the exposure row of that internal name too (so switching it off and on never widens it). */
	setStackAuth?: (
		stackId: string,
		slot: string,
		auth: RouteAuth,
		options?: { allow?: AllowOpening },
	) => Promise<void>;
	/** Replaces the dial of the frame probe (tests). */
	probeGet?: Parameters<typeof probeRoute>[1]["get"];
	/** Where the apps' icons are kept between runs; memory only without. */
	iconsDir?: string;
	/** Replaces the dial that looks for icons (tests). */
	iconGet?: UpstreamGet;
	/** The `neo.icon` label of the service behind one of a stack's routes (`slot` names it; the compose file's), if any. */
	stackIconLabel?: (
		stackId: string,
		slot: string,
	) => Promise<string | undefined>;
	/**
	 * One read of the run state of every stack (a lookup per route follows); null: unknown, so no route says it is stopped.
	 * Absent: no stack service.
	 */
	ownerRun?: () => Promise<OwnerRunLookup | null>;
	/** Replace the bound on that read and how long an answer is reused (tests). */
	ownerRunTimeoutMs?: number;
	ownerRunTtlMs?: number;
	onError?: (error: unknown) => void;
}

/** What the stack service knows about one stack's containers (`StackService.runningServices`). */
export interface StackRun {
	total: number;
	up: number;
	/** The running containers per compose service. */
	services: ReadonlyMap<string, number>;
}

/**
 * Whether the stack behind a route runs. No container of the stack is up: `stopped`. The route's service is known: it
 * decides (`running` when one of its containers is up, else `partial`). Otherwise the whole stack decides.
 */
export function ownerRunState(
	run: StackRun | undefined,
	service: string | undefined,
): OwnerRunState | null {
	if (!run || run.up === 0) return "stopped";
	if (service !== undefined)
		return (run.services.get(service) ?? 0) > 0 ? "running" : "partial";
	// Without the route's service a one-shot container that exited (init, migration) would hold a running stack at "partial":
	// only "all up" is believed, everything else is not known.
	return run.up === run.total ? "running" : null;
}

/**
 * The `ownerRun` read over the stack service: one read of Docker's containers, then a lookup per stack route (stack name =
 * compose project; the exposure row of the slot names the compose service the route points at).
 */
export function stackOwnerRun(d: {
	runningServices: () => Promise<ReadonlyMap<string, StackRun> | null>;
	stackName: (stackId: string) => string | undefined;
	serviceOf: (stackId: string, slot: string) => string | undefined;
	/** A stack that sleeps (sleep when idle): a visit wakes it, so it counts as up. */
	asleep?: (stackId: string) => boolean;
}): () => Promise<OwnerRunLookup | null> {
	return async () => {
		const runs = await d.runningServices();
		if (!runs) return null;
		return (stackId, slot) => {
			const name = d.stackName(stackId);
			if (name === undefined) return null;
			const service = d.serviceOf(stackId, slot);
			if (d.asleep?.(stackId))
				return { state: "running", service: service ?? null };
			const state = ownerRunState(runs.get(name), service);
			return state === null ? null : { state, service: service ?? null };
		};
	};
}

/** How long the list waits for Docker before it answers without the run state, and how long one answer is reused. */
export const OWNER_RUN_TIMEOUT_MS = 2000;
export const OWNER_RUN_TTL_MS = 3000;

/**
 * The stacks' run state for the lookups of one list: the one Docker read is bounded (a timeout is "unknown", so the list
 * never waits for a hung Docker), shared between callers that ask while it runs, and the last answer is reused for a few
 * seconds (icon polling and several windows ask often).
 */
export class OwnerRunReader {
	private cache: { at: number; value: OwnerRunLookup | null } | null = null;
	private flight: Promise<OwnerRunLookup | null> | null = null;

	constructor(
		private readonly d: {
			read: () => Promise<OwnerRunLookup | null>;
			clock: () => number;
			onError?: (error: unknown) => void;
			timeoutMs?: number;
			ttlMs?: number;
		},
	) {}

	async get(): Promise<OwnerRunLookup | null> {
		const { cache } = this;
		if (cache && this.d.clock() - cache.at < (this.d.ttlMs ?? OWNER_RUN_TTL_MS))
			return cache.value;
		if (!this.flight) {
			const flight: Promise<OwnerRunLookup | null> = this.d
				.read()
				.catch((error) => {
					this.d.onError?.(error);
					return null;
				})
				.then((value) => {
					this.cache = { at: this.d.clock(), value };
					return value;
				})
				.finally(() => {
					if (this.flight === flight) this.flight = null;
				});
			this.flight = flight;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<null>((resolve) => {
			timer = setTimeout(
				() => resolve(null),
				this.d.timeoutMs ?? OWNER_RUN_TIMEOUT_MS,
			);
		});
		try {
			return await Promise.race([this.flight, late]);
		} finally {
			clearTimeout(timer);
		}
	}
}

function ownerFields(
	found: ReturnType<OwnerRunLookup>,
): Pick<ServiceApp, "ownerState" | "ownerService"> {
	if (!found) return {};
	return {
		ownerState: found.state,
		ownerService: found.state === "partial" ? found.service : null,
	};
}

/** Looks one stack-owned route up: its run state and the service it points at (null: the owner is gone). */
export type OwnerRunLookup = (
	stackId: string,
	slot: string,
) => { state: OwnerRunState; service: string | null } | null;

/** The service apps of the Desktop view: the gateway's routes the desktop can show in a window (5.1, 5.5). */
export class DesktopServices {
	private readonly probes = new Map<string, ServiceProbeResult>();
	/** The apps' own icons: found at each route's upstream, served by `GET /api/desktop/icon/<routeId>`. */
	readonly icons: DesktopIcons;

	private readonly ownerRun?: OwnerRunReader;

	constructor(private readonly d: DesktopServicesDeps) {
		if (d.ownerRun)
			this.ownerRun = new OwnerRunReader({
				read: d.ownerRun,
				clock: d.clock,
				onError: d.onError,
				timeoutMs: d.ownerRunTimeoutMs,
				ttlMs: d.ownerRunTtlMs,
			});
		this.icons = new DesktopIcons({
			clock: d.clock,
			route: (id) => d.gateway.routes().find((r) => r.id === id),
			assertUpstream: (route) => d.gateway.assertRouteUpstream(route),
			ownHost: (route) => {
				const names = d.gateway.names();
				if (!names) return undefined;
				try {
					return new URL(internalUrl(route.label, names)).hostname;
				} catch {
					return undefined;
				}
			},
			// Per route: the label of the service behind this very route (its owner's slot names the internal name).
			label: async (route) =>
				route.owner.kind === "stack"
					? d.stackIconLabel?.(route.owner.id, ownerSlotOf(route.owner))
					: undefined,
			get: d.iconGet,
			dir: d.iconsDir,
			onError: d.onError,
		});
	}

	async list(): Promise<ServiceApp[]> {
		const names = this.d.gateway.names();
		if (!names) return [];
		const hasStackRoute = this.d.gateway
			.routes()
			.some((r) => r.owner.kind === "stack");
		const run = hasStackRoute ? ((await this.ownerRun?.get()) ?? null) : null;
		const out: ServiceApp[] = [];
		const live = new Set<string>();
		for (const route of this.d.gateway.routes()) {
			live.add(route.id);
			const owner = route.owner;
			if (owner.kind === "panel") continue;
			const ownerName =
				owner.kind === "stack"
					? this.d.stackName(owner.id)
					: owner.kind === "machine"
						? this.d.machineName(owner.uuid)
						: owner.kind === "vscode"
							? this.d.vscodeName?.(owner.id)
							: (this.d.appName?.(owner.id) ?? route.label);
			if (!ownerName) continue;
			const probe = this.probes.get(route.id);
			const icon = this.icons.peek(route);
			out.push({
				routeId: route.id,
				label: route.label,
				title: ownerName,
				origin: internalUrl(route.label, names),
				owner: { kind: owner.kind, name: ownerName },
				auth: route.auth,
				frame: probe?.frame ?? "unknown",
				checkedAt: probe?.checkedAt ?? null,
				iconUrl: icon.url,
				iconName: icon.name,
				...(owner.kind === "stack" && run
					? ownerFields(run(owner.id, ownerSlotOf(owner)))
					: {}),
			});
		}
		// a probe of a route that is gone is dropped, and so is its icon
		for (const id of this.probes.keys())
			if (!live.has(id)) this.probes.delete(id);
		this.icons.retain(live);
		return out;
	}

	/**
	 * The one-time URL that loads a desktop-only app in a frame. NOT_FOUND: no such desktop-only route (a route with
	 * `auth: "none"` is opened by its plain address and needs no ticket).
	 */
	open(
		sessionId: string,
		sessionEndsAt: number,
		routeId: string,
		next: string,
		/**
		 * The caller's check for the route found here (throws to refuse) and the time its grant may last until. The VS Code
		 * route is a shell: without a gate it is refused, so a caller that forgets the check gets no ticket.
		 */
		gate?: (route: GatewayRoute) => number,
	): ServiceOpenResult {
		const names = this.d.gateway.names();
		const route = this.d.gateway.routes().find((r) => r.id === routeId);
		if (!names || !route)
			throw new NeoError("NOT_FOUND", "That app is not a desktop-only app");
		if (route.owner.kind === "vscode" && !gate)
			throw new NeoError("FORBIDDEN", "That app needs its own checks");
		const endsAt = gate ? Math.min(sessionEndsAt, gate(route)) : sessionEndsAt;
		const issued = this.d.grants.issueTicket(sessionId, endsAt, routeId);
		if (!issued)
			throw new NeoError("NOT_FOUND", "That app is not a desktop-only app");
		const url = new URL(
			`${SVC_WELL_KNOWN}enter`,
			internalUrl(route.label, names),
		);
		url.searchParams.set("t", issued.ticket);
		url.searchParams.set("next", next);
		return { url: url.toString(), expiresAt: issued.expiresAt };
	}

	/** Probes whether a route's app answers (the framing is the gateway's, FA) and remembers the answer until the next probe. */
	async probe(routeId: string): Promise<ServiceProbeResult> {
		const route = this.d.gateway.routes().find((r) => r.id === routeId);
		if (!route || route.owner.kind === "panel")
			throw new NeoError("NOT_FOUND", "No such app");
		// The stored upstream goes through its owner's policy again right before the dial.
		this.d.gateway.assertRouteUpstream(route);
		const result = await probeRoute(route, {
			clock: this.d.clock,
			get: this.d.probeGet,
		});
		// An app that has just started answering may have an icon now that it did not have when it was asked last.
		if (result.frame === "ok" && this.probes.get(routeId)?.frame !== "ok")
			this.icons.invalidateMissing(routeId);
		this.probes.set(routeId, result);
		return result;
	}

	/** Switching a route's access; the caller decided whether the routing check applies. */
	async setAuth(
		routeId: string,
		auth: RouteAuth,
		options: { allow?: AllowOpening } = {},
	): Promise<void> {
		const route = this.d.gateway.routes().find((r) => r.id === routeId);
		if (!route || route.owner.kind === "panel")
			throw new NeoError("NOT_FOUND", "No such app");
		// A stack route is one of several: setStackAuth gets the slot of this very route.
		if (route.owner.kind === "stack" && this.d.setStackAuth)
			await this.d.setStackAuth(
				route.owner.id,
				ownerSlotOf(route.owner),
				auth,
				options,
			);
		else await this.d.gateway.setRouteAuth(routeId, auth, options);
		// `check` denies a grant of a route that is not `neo` anyway; this frees the memory at once.
		if (auth !== "neo") this.d.grants.revokeRoute(routeId);
	}
}

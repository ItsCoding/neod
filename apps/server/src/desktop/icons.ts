import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	DESKTOP_ICON,
	type GatewayRoute,
	ICON_NAME,
	isSafeNextPath,
	isUnixUpstream,
	NeoError,
} from "@neo/shared";
import { type IconKind, inspectIcon } from "./icon-image.js";
import {
	dialUpstream,
	type FoundIcon,
	findIcon,
	type UpstreamGet,
} from "./icon-resolve.js";

// Milestone AI: the cache of the apps' own icons. One entry per gateway route, in memory and (when a folder is given) on
// disk, so a restart does not ask every app again. An entry says what was found at a moment, for which upstream:
//   - a picture: kept for `POSITIVE_TTL_MS`, then looked for again in the background while the old one is still served;
//   - nothing, though the app answered: not asked again for `NEGATIVE_TTL_MS`;
//   - nothing, because the app did not answer: asked again after `UNREACHABLE_TTL_MS`.
// An entry made for another upstream than the route has now (the route changed) is not used. At most one search per route
// runs at a time, and a route that is not in the gateway is never dialled.

export const POSITIVE_TTL_MS = 12 * 60 * 60 * 1000;
/** How often the `neo.icon` label of a stack service is read again (a redeploy or an edited compose file may change it). */
export const LABEL_RECHECK_MS = 60 * 1000;
export const NEGATIVE_TTL_MS = 60 * 60 * 1000;
export const UNREACHABLE_TTL_MS = 2 * 60 * 1000;
/** "Refresh icon": one per route in this time; the search dials the app, so a click that repeats must not repeat the dial. */
export const REFRESH_MIN_MS = 30 * 1000;

export interface IconPayload {
	bytes: Buffer;
	mime: string;
	kind: IconKind;
	/** SHA-256 of the bytes, hex. */
	etag: string;
}

interface Entry {
	fingerprint: string;
	fetchedAt: number;
	/** The `neo.icon` label as read when the entry was made. */
	label: string | null;
	/** The built-in icon the label named. */
	builtin: string | null;
	icon: IconPayload | null;
	/** The app answered (any status) when this entry was made. */
	reachable: boolean;
}

export interface IconsDeps {
	clock: () => number;
	/** The route with this id, or undefined (gone, or never one). */
	route: (routeId: string) => GatewayRoute | undefined;
	/** The owner's policy for the route's stored upstream, again right before every dial (throws to refuse). */
	assertUpstream: (route: GatewayRoute) => void;
	/** The host part of the route's public name, so a page that spells its own address still resolves to the upstream. */
	ownHost: (route: GatewayRoute) => string | undefined;
	/** The `neo.icon` label of the stack service behind a route; undefined for other routes or without a label. */
	label?: (route: GatewayRoute) => Promise<string | undefined>;
	/** Replaces the dial (tests). */
	get?: UpstreamGet;
	/** Where entries are kept between runs (0700); memory only without. */
	dir?: string;
	onError?: (error: unknown) => void;
}

const ROUTE_ID = /^[a-z0-9]{12}$/;

const fingerprintOf = (route: GatewayRoute): string => {
	const u = route.upstream;
	if (isUnixUpstream(u)) return `${route.owner.kind}|unix:${u.path}`;
	return `${route.owner.kind}|${u.scheme}://${u.host}:${u.port}|${u.tlsInsecure ? "insecure" : "verified"}|${u.serverName ?? ""}`;
};

/** A `neo.icon` value: a path on the service, or the name of a built-in icon. Anything else is ignored. */
export function parseIconLabel(
	value: string | undefined,
): { path: string } | { builtin: string } | null {
	if (value === undefined) return null;
	const text = value.trim();
	if (text.startsWith("/") && isSafeNextPath(text)) return { path: text };
	if (ICON_NAME.test(text)) return { builtin: text };
	return null;
}

export class DesktopIcons {
	private readonly entries = new Map<string, Entry>();
	private readonly loaded = new Set<string>();
	private readonly inflight = new Map<string, Promise<void>>();
	private readonly labelCheckedAt = new Map<string, number>();
	private readonly refreshedAt = new Map<string, number>();

	constructor(private readonly d: IconsDeps) {}

	// ---- what the service list shows ----

	/**
	 * The icon state of a route, from memory: the URL the panel loads it from (null: the server looked and there is none;
	 * undefined: it has not looked yet, so ask again shortly) and the built-in icon a label asked for. A route with no entry,
	 * a stale one or one whose upstream changed starts a search in the background.
	 */
	peek(route: GatewayRoute): {
		url: string | null | undefined;
		name: string | null;
	} {
		const entry = this.entryOf(route);
		if (this.needsSearch(route, entry)) void this.search(route);
		else if (entry) this.recheckLabel(route, entry);
		if (!entry || entry.fingerprint !== fingerprintOf(route))
			return { url: undefined, name: null };
		return {
			url: entry.icon
				? `${DESKTOP_ICON.PATH}/${route.id}?v=${entry.icon.etag.slice(0, 12)}`
				: null,
			name: entry.builtin,
		};
	}

	/**
	 * The picture held for a route, without waiting for one: for a page that is answered at once. A search starts in the
	 * background when nothing is held or what is held is old.
	 */
	held(route: GatewayRoute): IconPayload | null {
		if (route.owner.kind === "panel") return null;
		const entry = this.entryOf(route);
		if (this.needsSearch(route, entry)) void this.search(route);
		return entry && entry.fingerprint === fingerprintOf(route)
			? entry.icon
			: null;
	}

	/** The picture for a route, searching for it when nothing is known yet. Null: none, or not a route. */
	async get(routeId: string): Promise<IconPayload | null> {
		if (!ROUTE_ID.test(routeId)) return null;
		const route = this.d.route(routeId);
		if (!route || route.owner.kind === "panel") return null;
		let entry = this.entryOf(route);
		if (entry && entry.fingerprint !== fingerprintOf(route)) entry = undefined;
		if (!entry) {
			await this.search(route);
			entry = this.entryOf(route);
		} else if (this.needsSearch(route, entry)) {
			// a picture that is stale is still better than none; a negative one that expired is looked for now
			if (entry.icon) void this.search(route);
			else {
				await this.search(route);
				entry = this.entryOf(route);
			}
		}
		return entry && entry.fingerprint === fingerprintOf(route)
			? entry.icon
			: null;
	}

	/** An app that was not reachable (or had no icon) may be now: the next look at the list searches again. */
	invalidateMissing(routeId: string): void {
		const entry = this.entries.get(routeId);
		if (entry && entry.icon === null) entry.fetchedAt = 0;
	}

	/**
	 * "Refresh icon": drops what is known about the route (memory and disk) and looks again now, whatever the lifetimes say.
	 * The search is the usual one (the route's pinned upstream, the owner's policy right before the dial), so this gives the
	 * caller no new reach; at most one per route per `REFRESH_MIN_MS`. Returns the route's label (for the audit).
	 * NOT_FOUND: not a route, or the panel's; CONFLICT: refreshed a moment ago.
	 */
	refresh(routeId: string): string {
		const route = ROUTE_ID.test(routeId) ? this.d.route(routeId) : undefined;
		if (!route || route.owner.kind === "panel")
			throw new NeoError("NOT_FOUND", "No such app");
		const now = this.d.clock();
		const last = this.refreshedAt.get(routeId);
		if (last !== undefined && now - last < REFRESH_MIN_MS)
			throw new NeoError(
				"CONFLICT",
				`The icon was refreshed a moment ago. Try again in ${Math.ceil((REFRESH_MIN_MS - (now - last)) / 1000)} seconds.`,
			);
		this.refreshedAt.set(routeId, now);
		this.forget(routeId);
		void this.search(route);
		return route.label;
	}

	/** The route is gone: its entry goes with it. */
	forget(routeId: string): void {
		this.entries.delete(routeId);
		this.loaded.delete(routeId);
		this.labelCheckedAt.delete(routeId);
		if (this.d.dir && ROUTE_ID.test(routeId)) {
			rmSync(join(this.d.dir, `${routeId}.json`), { force: true });
			rmSync(join(this.d.dir, `${routeId}.bin`), { force: true });
		}
	}

	/** Forgets every route that is not in `live`. */
	retain(live: ReadonlySet<string>): void {
		for (const id of [...this.entries.keys()])
			if (!live.has(id)) this.forget(id);
		for (const id of [...this.refreshedAt.keys()])
			if (!live.has(id)) this.refreshedAt.delete(id);
	}

	// ---- searching ----

	private needsSearch(route: GatewayRoute, entry: Entry | undefined): boolean {
		if (!entry || entry.fingerprint !== fingerprintOf(route)) return true;
		const age = this.d.clock() - entry.fetchedAt;
		if (entry.icon) return age >= POSITIVE_TTL_MS;
		return age >= (entry.reachable ? NEGATIVE_TTL_MS : UNREACHABLE_TTL_MS);
	}

	/**
	 * A stack's `neo.icon` label can change without its upstream changing (a redeploy, an edited compose file). At most once
	 * a minute per route the label is read again, and a different one starts a new search at once.
	 */
	private recheckLabel(route: GatewayRoute, entry: Entry): void {
		if (!this.d.label || this.inflight.has(route.id)) return;
		const now = this.d.clock();
		if (
			now - (this.labelCheckedAt.get(route.id) ?? entry.fetchedAt) <
			LABEL_RECHECK_MS
		)
			return;
		this.labelCheckedAt.set(route.id, now);
		this.d
			.label(route)
			.then((label) => {
				if ((label ?? null) !== entry.label) {
					entry.fetchedAt = 0;
					void this.search(route);
				}
			})
			.catch((error) => this.d.onError?.(error));
	}

	/** One search per route at a time; callers share it. Never rejects. */
	private search(route: GatewayRoute): Promise<void> {
		const running = this.inflight.get(route.id);
		if (running) return running;
		const run = this.look(route)
			.catch((error) => {
				this.d.onError?.(error);
				this.settle(route, null, false);
			})
			.finally(() => this.inflight.delete(route.id));
		this.inflight.set(route.id, run);
		return run;
	}

	private async look(route: GatewayRoute): Promise<void> {
		const fingerprint = fingerprintOf(route);
		try {
			// The stored upstream goes through its owner's policy right before the dial, as the frame probe's does.
			this.d.assertUpstream(route);
		} catch {
			// Not dialled; "none" for now, so the list stops waiting for an answer (it is asked again after two minutes).
			this.settle(route, null, false);
			return;
		}
		// A route that dials a unix socket (the VS Code app) has no page to take an icon from: it keeps the default one.
		if (isUnixUpstream(route.upstream)) {
			this.store(route.id, this.settle(route, null, true));
			return;
		}
		let label: string | null = null;
		try {
			label = (await this.d.label?.(route)) ?? null;
		} catch (error) {
			this.d.onError?.(error);
		}
		const parsed = parseIconLabel(label ?? undefined);
		const found = await findIcon(
			{ target: route.upstream, ownHost: this.d.ownHost(route) },
			this.d.get ?? dialUpstream,
			parsed && "path" in parsed ? parsed.path : undefined,
		);
		// The route may have changed while the app was asked: what was found belongs to the old upstream then.
		const now = this.d.route(route.id);
		if (!now || fingerprintOf(now) !== fingerprint) return;
		this.store(
			route.id,
			this.settle(route, found.icon, found.reachable, {
				label,
				builtin: parsed && "builtin" in parsed ? parsed.builtin : null,
			}),
		);
	}

	/** Records what is known about a route now (memory only; `look` also writes it to disk). */
	private settle(
		route: GatewayRoute,
		icon: FoundIcon | null,
		reachable: boolean,
		label: { label: string | null; builtin: string | null } = {
			label: null,
			builtin: null,
		},
	): Entry {
		const entry: Entry = {
			fingerprint: fingerprintOf(route),
			fetchedAt: this.d.clock(),
			label: label.label,
			builtin: label.builtin,
			icon: icon ? payloadOf(icon) : null,
			reachable,
		};
		this.entries.set(route.id, entry);
		this.loaded.add(route.id);
		return entry;
	}

	// ---- memory and disk ----

	private entryOf(route: GatewayRoute): Entry | undefined {
		if (!this.loaded.has(route.id)) {
			this.loaded.add(route.id);
			const read = this.read(route.id);
			if (read && !this.entries.has(route.id)) this.entries.set(route.id, read);
		}
		return this.entries.get(route.id);
	}

	private store(routeId: string, entry: Entry): void {
		const dir = this.d.dir;
		if (!dir || !ROUTE_ID.test(routeId)) return;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			const bin = join(dir, `${routeId}.bin`);
			if (entry.icon) this.replace(bin, entry.icon.bytes);
			else rmSync(bin, { force: true });
			this.replace(
				join(dir, `${routeId}.json`),
				Buffer.from(
					JSON.stringify({
						fingerprint: entry.fingerprint,
						fetchedAt: entry.fetchedAt,
						label: entry.label,
						builtin: entry.builtin,
						etag: entry.icon?.etag ?? null,
						reachable: entry.reachable,
					}),
				),
			);
		} catch (error) {
			// The cache is an optimisation: a folder that cannot be written costs a search after the next restart.
			this.d.onError?.(error);
		}
	}

	private replace(path: string, bytes: Buffer): void {
		const tmp = `${path}.tmp`;
		writeFileSync(tmp, bytes, { mode: 0o600 });
		renameSync(tmp, path);
	}

	/** An entry from disk, checked again like a fresh one: the folder is not trusted either. */
	private read(routeId: string): Entry | undefined {
		const dir = this.d.dir;
		if (!dir || !ROUTE_ID.test(routeId)) return undefined;
		const meta = join(dir, `${routeId}.json`);
		if (!existsSync(meta)) return undefined;
		try {
			const m = JSON.parse(readFileSync(meta, "utf8")) as Record<
				string,
				unknown
			>;
			if (
				typeof m.fingerprint !== "string" ||
				typeof m.fetchedAt !== "number" ||
				typeof m.reachable !== "boolean"
			)
				return undefined;
			const label = typeof m.label === "string" ? m.label : null;
			const builtin =
				typeof m.builtin === "string" && ICON_NAME.test(m.builtin)
					? m.builtin
					: null;
			let icon: IconPayload | null = null;
			if (m.etag !== null) {
				const bytes = readFileSync(join(dir, `${routeId}.bin`));
				const seen = inspectIcon(bytes);
				if (!seen.ok) return undefined;
				const etag = sha(bytes);
				if (etag !== m.etag) return undefined;
				icon = { bytes, mime: seen.mime, kind: seen.kind, etag };
			}
			return {
				fingerprint: m.fingerprint,
				fetchedAt: m.fetchedAt,
				label,
				builtin,
				icon,
				reachable: m.reachable,
			};
		} catch {
			return undefined;
		}
	}
}

const sha = (bytes: Buffer): string =>
	createHash("sha256").update(bytes).digest("hex");

const payloadOf = (found: FoundIcon): IconPayload => ({
	bytes: found.bytes,
	mime: found.mime,
	kind: found.kind,
	etag: sha(found.bytes),
});

// Sleep when idle for Docker stacks (scale-to-zero spec, milestone D1): the switches, one state machine per stack, and
// everything it reads and does on this host. The gateway asks `gatewayInput` on every apply; Caddy asks the waker.
import { randomUUID } from "node:crypto";
import { chmodSync } from "node:fs";
import {
	createServer,
	get as httpGet,
	type IncomingMessage,
	type Server,
} from "node:http";
import { get as httpsGet } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import type { ActivityDriver, CaddyAdmin, DockerDriver } from "@neo/host";
import {
	AccessPolicy,
	internalHost,
	NeoError,
	requireTcpUpstream,
	type SleepSettings,
	type StackSleepBadge,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { ActivityCollector } from "../activity/collector.js";
import type { ActivityEventSink } from "../activity/events.js";
import { devStackName } from "../apps/contract.js";
import type { Db } from "../db/open.js";
import { imageProject, publicHostname } from "../db/schema.js";
import type { SleepInput, SleepRoute } from "../gateway/caddy-sleep.js";
import type { GatewayService } from "../gateway/service.js";
import type { JobService } from "../jobs/service.js";
import { servedServices } from "../publishing/routes.js";
import type { ProxyIpam } from "../stacks/ipam.js";
import type { StackService } from "../stacks/service.js";
import type { StackRow } from "../stacks/store.js";
import {
	type PowerAction,
	type SleepEventRow,
	Sleeper,
	type SleepHost,
	type SleepRecord,
	WAKES_PER_HOUR,
} from "./engine.js";
import { Markers } from "./markers.js";
import { AccessLog, clearSocket, StackUsage } from "./signals.js";
import { HISTORY_MS, SleepStore } from "./store.js";
import { createWaker, type WakeTarget } from "./waker.js";

export interface SleepPaths {
	/** The waker's socket (only neo and Caddy's group reach its directory). */
	waker: string;
	/** The loopback UDP port Caddy sends the access log of the opted-in names to (0: any free one). */
	logPort: number;
	/** The folder of the marker files that switch the gates (Caddy's group reads it). */
	markers: string;
	/** Caddy listens here for neo's ping (Caddy's own run directory). */
	heartbeat: string;
	/** The uninstaller's: root only. */
	remove: string;
}

export const SLEEP_PATHS: SleepPaths = {
	waker: "/var/lib/neo-gateway/caddy/stack-wake.sock",
	logPort: Number(process.env.NEO_SLEEP_LOG_PORT) || 8097,
	markers: "/var/lib/neo-gateway/caddy/sleep",
	heartbeat: "/run/neo-caddy/heartbeat.sock",
	remove: "/run/neo/stack-sleep-remove.sock",
};

export interface StackSleepDeps {
	db: Db;
	stacks: StackService;
	jobs: JobService;
	gateway: GatewayService;
	docker: Pick<DockerDriver, "containers" | "stats">;
	activity: ActivityDriver;
	caddy: Pick<CaddyAdmin, "upstreams">;
	ipam: ProxyIpam;
	now: () => number;
	error: (error: unknown) => void;
	/** The containers a terminal is attached to. */
	attached: () => Set<string>;
	events: () => ActivityEventSink | undefined;
	paths: SleepPaths;
	/** Whether the app answers (the mock host has no app to ask). */
	probe?: typeof probe;
	/** How often the detector looks. */
	tickMs?: number;
}

interface Endpoint {
	/** The gateway's key of the route. */
	key: string;
	/** How the waker and the settings know it: stable when the gateway makes the route anew. */
	slot: string;
	host: string;
	kind: "private" | "public";
	tier: SleepRoute["tier"];
	upstream: {
		host: string;
		port: number;
		scheme: "http" | "https";
		tlsInsecure: boolean;
		serverName?: string | undefined;
	};
}

export type StaysAwake = "log" | "job" | "network" | "cpu" | "measuring" | null;

export interface SleepView {
	/** Why it cannot be switched on (or does not fall asleep); null when it can. */
	reason: string | null;
	urls: {
		slot: string;
		host: string;
		kind: "private" | "public";
		/** A public name without Cloudflare Access. */
		open: boolean;
	}[];
	/** The stack's direct LAN port, which wakes nothing. */
	directPort: number | null;
	enabled: boolean;
	/** Sleep cannot work as it should (neo has no port for Caddy's access log); null when all is well. */
	problem: string | null;
	/** The stored settings, also while switched off. */
	settings: SleepSettings | null;
	status: {
		state: SleepRecord["state"];
		since: number;
		/** A request or a terminal is open now. */
		active: boolean;
		keepUntil: number;
		/** Why an awake stack does not go to sleep, besides requests, a terminal and Keep awake; null when nothing else. */
		staysAwake: StaysAwake;
		lastError: string | null;
		wakingTooOften: boolean;
	} | null;
	history: {
		/** Newest day first. */
		days: { at: number; wakes: number; failed: number; refused: number }[];
		/** Wakes of the last 30 days by where they came from. */
		tiers: Partial<Record<SleepEventRow["tier"], number>>;
		/** The median of the last five wakes. */
		typicalMs: number | null;
		recent: SleepEventRow[];
	};
}

const HOUR = 3_600_000;
const TICK_MS = 30_000;

const TIER_TEXT: Record<SleepEventRow["tier"], string> = {
	public: "Public",
	"public-access": "Public (Cloudflare Access)",
	lan: "LAN",
	tailnet: "Tailscale",
	owner: "you",
	automation: "automation",
	idle: "no use",
	outside: "outside neod",
};

/** The Activity line of a change of state. */
function activityText(
	name: string,
	e: SleepEventRow,
	reason?: string,
): { title: string; detail: string; severity: "info" | "warn" | "error" } {
	const seconds = `${Math.max(1, Math.round(e.durationMs / 1000))} s`;
	const from =
		e.tier === "owner" ? "Wake now" : `request from ${TIER_TEXT[e.tier]}`;
	const by = `By ${TIER_TEXT[e.tier]}.`;
	switch (e.event) {
		case "slept":
			return {
				title: `${name} went to sleep`,
				detail: by,
				severity: "info",
			};
		case "woke":
			return {
				title: `${name} woke: ${from}, ${seconds}`,
				detail: "",
				severity: "info",
			};
		case "wake-failed":
			return {
				title: `${name} could not wake`,
				detail: `The ${from} was not served. Check the stack's logs.`,
				severity: "error",
			};
		case "wake-refused":
			return {
				title: `${name} is being woken too often`,
				detail: `More than ${WAKES_PER_HOUR} wakes in an hour. Is something polling it?`,
				severity: "warn",
			};
		case "sleep-failed":
			return {
				title: `${name} did not go to sleep`,
				detail: reason
					? `${reason.replace(/[.!?]*$/, ".")} Check the stack's logs and the gateway.`
					: "Check the stack's logs and the gateway.",
				severity: "warn",
			};
		case "started":
			return { title: `${name} is awake again`, detail: by, severity: "info" };
		case "stopped":
			return {
				title: `${name} was stopped and will not wake on its own`,
				detail: by,
				severity: "info",
			};
	}
}

/**
 * Whether the app of a route answers: a GET with the route's host name and nothing of any visitor, no redirect followed.
 * On `/` any answer counts but 502, 503 and 504; a path of the owner's must say 2xx or 3xx.
 */
export function probe(target: Endpoint, path: string): Promise<boolean> {
	return new Promise((resolve) => {
		const { upstream } = target;
		const secure = upstream.scheme === "https";
		const options = {
			hostname: upstream.host,
			port: upstream.port,
			path,
			headers: { host: target.host },
			agent: false,
			signal: AbortSignal.timeout(2000),
			...(secure
				? {
						rejectUnauthorized: !upstream.tlsInsecure,
						servername: upstream.serverName ?? "",
					}
				: {}),
		};
		const answered = (res: IncomingMessage) => {
			const status = res.statusCode ?? 0;
			res.destroy();
			resolve(
				path === "/"
					? status > 0 && ![502, 503, 504].includes(status)
					: status >= 200 && status < 400,
			);
		};
		const req = secure
			? httpsGet(options, answered)
			: httpGet(options, answered);
		req.on("error", () => resolve(false));
	});
}

export class StackSleep {
	private readonly store: SleepStore;
	/** Of the stacks that have it on. */
	private readonly sleepers = new Map<string, Sleeper>();
	/** Settings being saved: nothing else happens to that stack. */
	private readonly changing = new Set<string>();
	/** The opted-in host names, for the log. */
	private hosts = new Map<string, string>();
	/** Which stack serves a slot, as of the last gateway apply or tick: the waker reads nothing else per request. */
	private slots = new Map<string, { id: string; name: string }>();
	private shown = new Map<string, string>();
	private readonly log: AccessLog;
	private readonly markers: Markers;
	private readonly usage: StackUsage;
	private waker: Server | undefined;
	private cleanup: Server | undefined;
	private timer: NodeJS.Timeout | undefined;
	private ticking = false;
	private removing = false;
	private live = false;
	/** Set while neo has no port for the access log: stacks do not fall asleep, sleeping ones still wake. */
	private logProblem: string | null = null;

	constructor(private readonly d: StackSleepDeps) {
		this.store = new SleepStore(d.db);
		for (const row of d.stacks.store.list()) {
			const saved = this.store.get(row.id);
			if (saved?.enabled)
				this.sleepers.set(row.id, this.build(row, saved.record));
		}
		const collector = new ActivityCollector({
			activity: d.activity,
			docker: d.docker,
			clock: d.now,
		});
		this.usage = new StackUsage({
			now: d.now,
			collect: () => collector.collect(null),
			containers: () => d.docker.containers({ all: false }),
		});
		this.markers = new Markers(d.paths.markers);
		this.log = new AccessLog({
			port: d.paths.logPort,
			heartbeat: d.paths.heartbeat,
			now: d.now,
			onRequest: (host, status) => this.visited(host, status),
		});
		d.stacks.onDeployed(async (row) => {
			// a deploy starts the containers
			await this.sleepers.get(row.id)?.external("start", "owner")(true);
		});
		d.stacks.onDeleted((row) => {
			this.sleepers.delete(row.id);
			this.store.remove(row.id);
		});
		d.stacks.sleepBadge = (id) => this.badge(id);
		d.stacks.onPower = (id, kind, by) =>
			this.sleepers.get(id)?.external(kind, by);
	}

	// ---- what the gateway serves ----

	private routes(id: string): Endpoint[] {
		const { gateway, db, ipam } = this.d;
		const names = gateway.names();
		const result: Endpoint[] = [];
		if (names) {
			const disabled = new Set(gateway.disabledRoutes().map((r) => r.routeId));
			for (const route of gateway.routesOf("stack", id)) {
				if (disabled.has(route.id) || route.owner.kind !== "stack") continue;
				try {
					gateway.assertRouteUpstream(route);
				} catch {
					continue;
				}
				const upstream = requireTcpUpstream(route.upstream);
				result.push({
					key: `private:${route.id}`,
					slot: `private:${route.owner.slot || route.id}`,
					host: internalHost(route.label, names),
					kind: "private",
					tier: "internal",
					upstream,
				});
			}
		}
		for (const row of db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.stackId, id))
			.all()) {
			// the names the tunnel serves (publishing/tunnel-input.ts)
			if (!row.enabled || row.kind !== "stack" || !row.port) continue;
			if (row.dnsState !== "ok" && row.dnsState !== "pending") continue;
			const held = ipam.forStack(id).find((a) => a.service === row.service);
			if (!held) continue;
			const access = AccessPolicy.safeParse(row.access);
			result.push({
				key: `public:${row.hostname}`,
				slot: `public:${row.id}`,
				host: row.hostname,
				kind: "public",
				tier:
					access.success && access.data.mode === "access"
						? "public-access"
						: "public",
				upstream: {
					host: held.ip,
					port: row.port,
					scheme: "http",
					tlsInsecure: false,
				},
			});
		}
		return result;
	}

	/** The routes whose gate is switched on: the stacks that are going to sleep, asleep or waking. */
	private dormantSlots(): Set<string> {
		const slots = new Set<string>();
		for (const [id, sleeper] of this.sleepers)
			if (sleeper.dormant)
				for (const route of this.routes(id)) slots.add(route.slot);
		return slots;
	}

	/** For the gateway's apply: the opted-in routes (their gates are switched by markers, not by a change of routes). */
	gatewayInput(): SleepInput | undefined {
		if (!this.live) return undefined;
		const routes = new Map<string, SleepRoute>();
		const hosts = new Map<string, string>();
		const slots = new Map<string, { id: string; name: string }>();
		for (const [id, sleeper] of this.sleepers)
			for (const route of this.routes(id)) {
				hosts.set(route.host, id);
				slots.set(route.slot, {
					id,
					name: this.d.stacks.store.byId(id)?.name ?? id,
				});
				routes.set(route.key, {
					slot: route.slot,
					tier: route.tier,
					ignore: sleeper.record.settings.ignorePaths,
				});
			}
		this.hosts = hosts;
		this.slots = slots;
		// whatever route the gateway is about to serve finds its marker as it should be
		this.syncMarkers();
		return {
			wakerSocket: this.d.paths.waker,
			// without a socket of its own (a failed bind) the port asked for: nobody listens, the log counts as dead
			logPort: this.log.port || this.d.paths.logPort || 8097,
			heartbeatSocket: this.d.paths.heartbeat,
			markerDir: this.d.paths.markers,
			routes,
		};
	}

	/** Puts the markers in step with the states: a sleep or a wake changes no configuration, so Caddy is not reloaded. */
	private syncMarkers(): boolean {
		const ok = this.markers.sync(this.dormantSlots());
		if (!ok) this.d.error(new Error("The sleep markers could not be written"));
		return ok;
	}

	/** The gateway takes the routes and settings of the opted-in stacks (a reload of Caddy). */
	private async applyGateway(): Promise<boolean> {
		const result = await this.d.gateway.apply();
		if (!result.ok) this.d.error(new Error(result.message ?? "gateway"));
		return result.ok;
	}

	/** A line of the access log. A 403 is somebody who may not use the app. */
	private visited(host: string, status: number): void {
		if (status === 403) return;
		const id = this.hosts.get(host);
		if (id) this.sleepers.get(id)?.touch(this.d.now());
	}

	// ---- one stack ----

	private require(name: string): StackRow {
		const row = this.d.stacks.store.byName(name);
		if (!row) throw new NeoError("NOT_FOUND", "Stack not found.");
		return row;
	}

	private async containers(name: string) {
		const rows = (
			await this.d.docker.containers({ project: name, all: true })
		).filter((c) => c.project === name);
		return {
			running: rows.filter(
				(c) => c.state === "running" || c.state === "restarting",
			).length,
			paused: rows.filter((c) => c.state === "paused").length,
		};
	}

	private async power(id: string, action: PowerAction): Promise<void> {
		const row = this.d.stacks.store.byId(id);
		if (!row) throw new Error("The stack is gone");
		if (
			(action === "stop" || action === "pause") &&
			(await this.terminal(row.name))
		)
			throw new Error("A container terminal is open");
		const { jobId } = await this.d.stacks.sleepAction(
			row.name,
			action,
			randomUUID(),
		);
		await this.d.jobs.ended(jobId);
		const job = this.d.jobs.get(jobId);
		if (job?.state !== "succeeded")
			throw new Error(
				`The stack job (${action}) ${job?.state ?? "failed"}${job?.message ? `: ${job.message}` : ""}`,
			);
	}

	private async terminal(name: string): Promise<boolean> {
		const attached = this.d.attached();
		return (
			attached.size > 0 &&
			(await this.d.docker.containers({ project: name, all: true })).some((c) =>
				attached.has(c.id),
			)
		);
	}

	private async inUse(id: string): Promise<boolean> {
		const row = this.d.stacks.store.byId(id);
		if (!row) return false;
		if (await this.terminal(row.name)) return true;
		const addresses = new Set(
			this.routes(id).map((r) => `${r.upstream.host}:${r.upstream.port}`),
		);
		try {
			return (await this.d.caddy.upstreams()).some(
				(u) => u.requests > 0 && addresses.has(u.address),
			);
		} catch {
			// a missing signal counts as activity
			return true;
		}
	}

	private async reason(row: StackRow): Promise<string | null> {
		if (!this.live || this.removing || !this.d.gateway.names())
			return "Set up the neod gateway first: sleeping stacks are woken through it.";
		const dev = this.d.db
			.select()
			.from(imageProject)
			.all()
			.some((p) => p.appTemplate && devStackName(p.name) === row.name);
		if (dev) return "Dev stacks already use the Apps idle timer.";
		if (row.deployedRev === null) return "Deploy the stack first.";
		if (!this.routes(row.id).length)
			// a name gets its address on the stack's next deploy
			return servedServices(this.d.db, row.id).length > 0
				? "Deploy the stack again so that its URL reaches it."
				: "Publish a private or Cloudflare URL first.";
		if (row.source.kind === "git" && row.autoDeploy.mode !== "manual")
			return "The stack deploys itself from git. Set auto-deploy to manual first: a deploy would wake it each time.";
		try {
			if (await this.d.stacks.draftWaiting(row.name))
				return "A draft is waiting to be deployed. Deploy or discard it first.";
		} catch (error) {
			// a folder that does not answer: whether a draft waits is not known
			return error instanceof Error ? error.message : String(error);
		}
		return null;
	}

	private host(row: StackRow): SleepHost {
		const { id, name } = row;
		return {
			now: this.d.now,
			busy: () => this.changing.has(id) || this.d.stacks.busyByName().has(name),
			containers: () => this.containers(name),
			power: (action) => this.power(id, action),
			ready: async (slot) => {
				const sleeper = this.sleepers.get(id);
				if (!sleeper) return false;
				const routes = this.routes(id).filter(
					(r) => slot === undefined || r.slot === slot,
				);
				for (const route of routes)
					if (
						await (this.d.probe ?? probe)(
							route,
							sleeper.record.settings.readyPath,
						)
					)
						return true;
				return false;
			},
			delay: (ms) => delay(ms),
			reroute: async () => this.syncMarkers(),
			inUse: () => this.inUse(id),
			// the data of the stack as it is now, not as it was when the switch was turned on
			eligible: async () => {
				const current = this.d.stacks.store.byId(id);
				return !!current && (await this.reason(current)) === null;
			},
			save: (record) => {
				if (!this.d.stacks.store.byId(id)) return;
				this.store.save(id, record);
				// the views follow a change of state, not every flush of the last activity
				const shown = `${record.state}:${record.lastError !== null}`;
				if (this.shown.get(id) !== shown) {
					this.shown.set(id, shown);
					this.d.stacks.touch(name);
				}
			},
			event: (event, reason) => {
				this.store.addEvent(id, event);
				const text = activityText(name, event, reason);
				this.d.events()?.push({
					at: event.at,
					kind: "container",
					severity: text.severity,
					title: text.title.slice(0, 160),
					detail: text.detail || null,
					subjectKind: "stack",
					subjectKey: name,
					source: "stacks",
				});
				this.d.stacks.touch(name);
			},
			events: (since) => this.store.events(id, since),
		};
	}

	private build(row: StackRow, record: SleepRecord): Sleeper {
		return new Sleeper(record, this.host(row));
	}

	private typicalMs(events: SleepEventRow[]): number | null {
		const last = events
			.filter((e) => e.event === "woke")
			.slice(-5)
			.map((e) => e.durationMs)
			.sort((a, b) => a - b);
		return last[Math.floor(last.length / 2)] ?? null;
	}

	private badge(id: string): StackSleepBadge | undefined {
		const sleeper = this.sleepers.get(id);
		if (!sleeper) return undefined;
		const { record } = sleeper;
		return {
			state: record.state,
			since: record.stateSince,
			failed: record.state === "asleep" && record.lastError !== null,
			wakingTooOften: this.store
				.events(id, this.d.now() - HOUR)
				.some((e) => e.event === "wake-refused"),
			problem: this.logProblem !== null,
		};
	}

	/** The signal that blocks the idle timer now (the order the tick looks at them). */
	private staysAwake(row: StackRow): StaysAwake {
		if (!this.log.healthy()) return "log";
		if (this.d.stacks.busyByName().has(row.name)) return "job";
		return this.usage.why(row.name);
	}

	async view(name: string): Promise<SleepView> {
		const row = this.require(name);
		const sleeper = this.sleepers.get(row.id);
		const saved = this.store.get(row.id);
		const events = this.store.events(row.id, this.d.now() - HISTORY_MS);
		const days = new Map<number, SleepView["history"]["days"][number]>();
		const tiers: SleepView["history"]["tiers"] = {};
		for (const e of events) {
			if (!["woke", "wake-failed", "wake-refused"].includes(e.event)) continue;
			const at = new Date(e.at).setHours(0, 0, 0, 0);
			const day = days.get(at) ?? { at, wakes: 0, failed: 0, refused: 0 };
			if (e.event === "woke") {
				day.wakes++;
				tiers[e.tier] = (tiers[e.tier] ?? 0) + 1;
			} else if (e.event === "wake-failed") day.failed++;
			else day.refused++;
			days.set(at, day);
		}
		const open = new Set(
			this.routes(row.id)
				.filter((r) => r.tier === "public")
				.map((r) => r.slot),
		);
		return {
			reason: await this.reason(row),
			urls: this.routes(row.id).map(({ slot, host, kind }) => ({
				slot,
				host,
				kind,
				open: open.has(slot),
			})),
			directPort: row.direct?.hostPort ?? null,
			enabled: !!sleeper,
			problem: this.logProblem,
			settings: sleeper?.record.settings ?? saved?.record.settings ?? null,
			status: sleeper
				? {
						state: sleeper.record.state,
						since: sleeper.record.stateSince,
						active:
							sleeper.record.state === "awake" && (await this.inUse(row.id)),
						keepUntil: sleeper.record.keepUntil,
						staysAwake:
							sleeper.record.state === "awake" ? this.staysAwake(row) : null,
						lastError: sleeper.record.lastError,
						wakingTooOften: !!this.badge(row.id)?.wakingTooOften,
					}
				: null,
			history: {
				days: [...days.values()].sort((a, b) => b.at - a.at),
				tiers,
				typicalMs: this.typicalMs(events),
				recent: events.slice(-20).reverse(),
			},
		};
	}

	/** Switches it on or changes it (`settings`), or off (`null`: the stack is woken first). */
	async save(name: string, settings: SleepSettings | null): Promise<void> {
		const row = this.require(name);
		if (settings) this.d.stacks.assertWeb(row.name);
		const { id } = row;
		const old = this.sleepers.get(id);
		if (
			old?.pending ||
			this.changing.has(id) ||
			this.d.stacks.busyByName().has(name)
		)
			throw new NeoError("CONFLICT", "Wait for the current stack operation.");
		this.changing.add(id);
		try {
			if (settings) await this.enable(row, settings, old);
			else if (old) await this.disable(row, old);
		} finally {
			this.changing.delete(id);
		}
	}

	private async enable(
		row: StackRow,
		settings: SleepSettings,
		old: Sleeper | undefined,
	): Promise<void> {
		const { id, name } = row;
		const reason = await this.reason(row);
		if (reason) throw new NeoError("INVALID", reason);
		if (!this.routes(id).some((r) => settings.policies[r.slot] !== "never"))
			throw new NeoError("INVALID", "Allow wake on at least one URL.");
		// only the URLs the stack has now
		const slots = new Set(this.routes(id).map((r) => r.slot));
		const clean = {
			...settings,
			policies: Object.fromEntries(
				Object.entries(settings.policies).filter(([slot]) => slots.has(slot)),
			),
		};
		const previous = old?.record.settings;
		let sleeper = old;
		if (sleeper) sleeper.record.settings = clean;
		else {
			const { running, paused } = await this.containers(name);
			sleeper = this.build(row, {
				settings: clean,
				state: running > 0 || paused > 0 ? "awake" : "stopped",
				stateSince: this.d.now(),
				lastActivityAt: this.d.now(),
				keepUntil: 0,
				lastError: null,
			});
			this.sleepers.set(id, sleeper);
		}
		// the waker knows the stack's slots from here on, whatever the gateway does with the configuration
		this.gatewayInput();
		if (!(await this.applyGateway())) {
			if (old && previous) old.record.settings = previous;
			else this.sleepers.delete(id);
			await this.applyGateway();
			throw new NeoError(
				"UNAVAILABLE",
				"The gateway did not take the sleep settings. Check Settings ▸ Network.",
			);
		}
		this.store.save(id, sleeper.record);
		this.d.stacks.touch(name);
	}

	private async disable(row: StackRow, sleeper: Sleeper): Promise<void> {
		const { id, name } = row;
		if (sleeper.dormant) {
			// started, whether or not the app answers yet: without sleep it is a running stack like any other
			const { paused, running } = await this.containers(name);
			try {
				if (paused > 0) await this.power(id, "unpause");
				else if (running === 0) await this.power(id, "start");
			} catch {
				throw new NeoError(
					"UNAVAILABLE",
					"Could not wake this stack. Start or stop it manually first.",
				);
			}
		}
		this.sleepers.delete(id);
		if (!(await this.applyGateway())) {
			this.sleepers.set(id, sleeper);
			throw new NeoError(
				"UNAVAILABLE",
				"The gateway did not take the change. Check Settings ▸ Network.",
			);
		}
		this.store.save(id, { ...sleeper.record, state: "awake" }, false);
		this.shown.delete(id);
		this.d.stacks.touch(name);
	}

	async command(
		name: string,
		command: "sleep" | "wake" | "keep",
	): Promise<void> {
		const { id } = this.require(name);
		const sleeper = this.sleepers.get(id);
		if (!sleeper)
			throw new NeoError("INVALID", "Switch on Sleep when idle first.");
		if (command === "sleep") return sleeper.sleep("owner");
		if (sleeper.record.state === "stopped")
			throw new NeoError("INVALID", "Start the manually stopped stack first.");
		if (command === "wake" || sleeper.record.state === "asleep") {
			const first = this.routes(id)[0];
			if (!first)
				throw new NeoError("INVALID", "Publish a URL for the stack first.");
			await sleeper.wake(first.slot, "owner");
		}
		if (command === "keep") sleeper.keep();
	}

	/** A dormant stack: nothing but a wake may start it (the NAS watch and the health views ask). */
	dormant(id: string): boolean {
		return this.sleepers.get(id)?.dormant ?? false;
	}

	// ---- the clock ----

	async tick(): Promise<void> {
		if (this.ticking || this.removing) return;
		this.ticking = true;
		try {
			if (this.logProblem !== null) await this.openLog();
			// rebuilds the host names of the log as well
			this.gatewayInput();
			if (this.sleepers.size === 0) return;
			this.log.beat();
			const awake = [...this.sleepers].filter(
				([, s]) => s.record.state === "awake",
			);
			if (awake.length > 0) await this.usage.sample();
			for (const [id, sleeper] of this.sleepers) {
				const row = this.d.stacks.store.byId(id);
				if (!row || this.changing.has(id)) continue;
				try {
					if (
						sleeper.record.state === "awake" &&
						(!this.log.healthy() || this.usage.busy(row.name))
					)
						sleeper.touch(this.d.now());
					await sleeper.tick();
				} catch (error) {
					this.d.error(error);
				}
			}
			this.store.prune(this.d.now());
		} finally {
			this.ticking = false;
		}
	}

	private target(slot: string): WakeTarget | null {
		const known = this.slots.get(slot);
		const sleeper = known && this.sleepers.get(known.id);
		if (!known || !sleeper) return null;
		const { id, name } = known;
		return {
			name,
			policy: sleeper.record.settings.policies[slot] ?? "auto",
			ignore: sleeper.record.settings.ignorePaths,
			sleeper,
			typicalMs: () =>
				this.typicalMs(this.store.events(id, this.d.now() - HISTORY_MS)),
		};
	}

	// ---- start, stop, uninstall ----

	private async listen(
		server: Server,
		path: string,
		mode: number,
	): Promise<void> {
		clearSocket(path);
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(path, () => resolve());
		});
		chmodSync(path, mode);
	}

	/**
	 * Opens the port of the access log: the one asked for, or a free one when something else holds it (the gateway's
	 * configuration follows the port neo got). When no port can be bound, the log counts as dead: no stack falls asleep,
	 * and the card and Attention say why.
	 */
	private async openLog(): Promise<void> {
		const before = this.log.port;
		try {
			await this.log.listen();
			this.logProblem = null;
			if (this.log.movedFrom !== null)
				this.d.error(
					new Error(
						`Port ${this.log.movedFrom} (UDP) is taken: the access log of the gateway uses port ${this.log.port}`,
					),
				);
			// the gateway follows a changed port
			if (this.live && this.log.port !== before) void this.applyGateway();
		} catch (error) {
			this.logProblem =
				"neod cannot open a port for the gateway's access log. Stacks are not put to sleep, and sleeping ones still wake. neod tries again every 30 seconds.";
			this.d.error(error);
		}
	}

	async start(): Promise<void> {
		this.waker = createWaker({ target: (slot) => this.target(slot) });
		// installer stage 75 makes this directory setgid with group neo-caddy
		await this.listen(this.waker, this.d.paths.waker, 0o660);
		// a log that cannot be opened must not keep sleeping stacks from waking: go on, and say so
		await this.openLog();
		this.live = true;
		this.syncMarkers();
		this.cleanup = createServer((req, res) => {
			if (req.method !== "POST" || req.url !== "/prepare") {
				res.writeHead(404).end();
				return;
			}
			void this.wakeAll().then((report) => {
				res.writeHead(report.every((r) => r.ok) ? 200 : 503, {
					"content-type": "text/plain",
				});
				res.end(
					report
						.map((r) => `${r.name}: ${r.ok ? "awake" : r.error}\n`)
						.join(""),
				);
			});
		});
		// the uninstaller runs as root; this never goes on a socket Caddy reaches
		await this.listen(this.cleanup, this.d.paths.remove, 0o600).catch(
			this.d.error,
		);
		// the gateway's own start applies the configuration, after this (app.ts keeps the order)
		this.timer = setInterval(
			() => void this.tick().catch(this.d.error),
			this.d.tickMs ?? TICK_MS,
		);
		this.timer.unref();
		void this.tick().catch(this.d.error);
	}

	/**
	 * Wakes every sleeping stack and takes the switch off, all at once: the uninstaller's step before neo stops. Published
	 * apps stay reachable without neo.
	 */
	async wakeAll(): Promise<{ name: string; ok: boolean; error?: string }[]> {
		this.removing = true;
		try {
			const report = await this.wakeEach();
			// nothing sleeps any more: the folder goes too (the uninstaller removes it as well)
			if (this.sleepers.size === 0) this.markers.clear();
			return report;
		} finally {
			this.removing = false;
		}
	}

	private async wakeEach(): Promise<
		{ name: string; ok: boolean; error?: string }[]
	> {
		return await Promise.all(
			[...this.sleepers].map(async ([id, sleeper]) => {
				const name = this.d.stacks.store.byId(id)?.name ?? id;
				try {
					await sleeper.pending;
					await this.save(name, null);
					return { name, ok: true };
				} catch (error) {
					this.d.error(error);
					return {
						name,
						ok: false,
						error: error instanceof NeoError ? error.message : "did not wake",
					};
				}
			}),
		);
	}

	async close(): Promise<void> {
		clearInterval(this.timer);
		this.live = false;
		for (const server of [this.waker, this.cleanup]) {
			if (!server?.listening) continue;
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		}
		await this.log.close();
	}
}

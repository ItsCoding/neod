import { randomBytes } from "node:crypto";
import type { DockerDriver } from "@neo/host";
import {
	type AttentionItem,
	type Exposure,
	GatewayLabel,
	type InternalAddInput,
	type InternalName,
	type InternalRemoveInput,
	type InternalUpdateInput,
	internalUrl,
	type MachinesEvent,
	NeoError,
	ownerSlotOf,
	type PublicHostname,
	type RouteAccess,
	type RouteAuth,
	type RouteUpstream,
	type SetDirectInput,
	type SetLanAccessInput,
	type StackName,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import {
	forgetPortsWord,
	renewClient,
	storedClient,
} from "../app-login/clients.js";
import { forgetPublicPortsWord } from "../app-login/public-names.js";
import {
	publicNamesOfService,
	toldBesideAnyone,
} from "../app-login/public-rules.js";
import { toldFields } from "../app-login/public-tell.js";
import { assertNoGuestLeftNameless, toldOpening } from "../app-login/told.js";
import type { Db } from "../db/open.js";
import {
	gatewayRoute,
	publicHostname,
	stackExposure,
	stackPendingChange,
} from "../db/schema.js";
import {
	type AllowOpening,
	assertNoGuestsLetIn,
	assertOpeningAllowed,
	assertStaysProtected,
	guestsOpening,
	labelHolders,
	type Opening,
	sameOwner,
	together,
} from "../gateway/routes.js";
import { type GatewayService, NotLiveError } from "../gateway/service.js";
import { stackHref } from "../stacks/attention.js";
import { isElsewhere } from "../stacks/boxes.js";
import type { ProxyIpam } from "../stacks/ipam.js";
import type { StackService } from "../stacks/service.js";
import type { StackRow } from "../stacks/store.js";
import {
	machineNoDockerPolicy,
	ownerOf,
	StackRoutes,
	servedServices,
	stackUpstreamPolicy,
} from "./routes.js";
import {
	type MachineTargetRow,
	machineUpstream,
	publicUpstream,
	tunnelInput,
} from "./tunnel-input.js";
import { RouteVerifier } from "./verify.js";

// 3.8: what the owner publishes of a stack: an internal name (a gateway route to the stack's address on neo-proxy), a
// direct port on the LAN address, and LAN access for the stack's containers. Public names (3.11) are rows of
// `public_hostname` that this service only reads and turns into Caddy's tunnel server.

/** Ports neo itself listens on; a stack of this server cannot take them as its direct port. */
// 8460: the dev/test TCP port of the Drop public service (NEO_DROP_PUBLIC_PORT); the installed unit listens on a unix socket instead.
const NEO_PORTS = new Set([8080, 8091, 8444, 8460]);

export interface PublishingDeps {
	db: Db;
	stacks: Pick<
		StackService,
		| "store"
		| "get"
		| "knownServices"
		| "touch"
		| "onDeployed"
		| "onDeleted"
		| "assertWeb"
		| "boxAddress"
	> & {
		summaryExtras?: StackService["summaryExtras"];
		createDirect?: StackService["createDirect"];
	};
	gateway: GatewayService | undefined;
	ipam: ProxyIpam;
	docker: DockerDriver;
	clock: () => number;
	proxySubnet: string;
	lanSubnet: string;
	/** The LAN address of this host (`NEO_LAN_IP`), for the direct-port URL. */
	lanIp: () => string | null;
	/** The tunnel server's port and the tunnel ingress listener's port; absent: no tunnel server is ever built. */
	tunnel?: {
		port: number;
		ingressPort: number;
		dropSocket?: string;
		/** Given only with `app-login.provider` on. */
		signinSocket?: string;
	};
	/**
	 * The machines whose web address can be published. Absent where the machines feature (or its web address) is off: no
	 * machine name is then served, whatever route is stored. A machine that is gone is not served either.
	 */
	machines?: {
		byId(id: string): { state: string; ip: string | null } | undefined;
	};
	onError: (error: unknown) => void;
}

export class Publishing {
	readonly routes: StackRoutes;
	readonly verifier: RouteVerifier;
	private readonly unregister: (() => void)[] = [];
	/** Set by the Cloudflare service (3.11): removes a deleted stack's public names in Cloudflare. */
	hostnameCleanup?: (stackId: string) => Promise<void>;
	private lastTunnel: string | null = null;
	/** The hand-over of `lastTunnel` while it is pending, so a second call with the same input can wait for it. */
	private tunnelApply: Promise<void> | null = null;
	/** `state|ip` of each machine as the last machines event reported it. */
	private readonly machineSeen = new Map<string, string>();
	private started = false;
	private settling = false;
	private again = false;

	constructor(private readonly d: PublishingDeps) {
		this.routes = new StackRoutes({
			db: d.db,
			store: d.stacks.store,
			gateway: d.gateway,
			ipam: d.ipam,
			clock: d.clock,
			onError: d.onError,
		});
		this.verifier = new RouteVerifier({
			db: d.db,
			store: d.stacks.store,
			gateway: d.gateway,
			ipam: d.ipam,
			docker: d.docker,
			onError: d.onError,
		});
		d.stacks.summaryExtras = (row) => this.summary(row);
		// the direct port a new stack on another box is made with: opened by its first deploy, so nothing waits for one
		d.stacks.createDirect = async (row, direct) => {
			this.assertPortFree(direct.hostPort, row.id);
			await this.assertService(row.name, direct.service);
			d.stacks.store.update(row.id, { direct }, d.clock());
		};
	}

	/** Registers the upstream policies and the hooks, then puts the routes in place (once the gateway answers). */
	start(): void {
		this.started = true;
		const gateway = this.d.gateway;
		if (gateway) {
			this.unregister.push(
				gateway.registerUpstreamPolicy(
					"stack",
					stackUpstreamPolicy(this.d.ipam, this.d.proxySubnet),
				),
				gateway.registerUpstreamPolicy(
					"machine",
					machineNoDockerPolicy(this.d.proxySubnet, this.d.lanSubnet),
				),
				// A stack's name is put when the gateway becomes configured, not before.
				gateway.onChange(() => {
					void this.settle();
				}),
			);
		}
		this.d.stacks.onDeployed(async (row) => {
			this.d.db
				.delete(stackPendingChange)
				.where(eq(stackPendingChange.stackId, row.id))
				.run();
			// A stack-level failure (the gateway, the bulk removal) is reported and kept as the stack's problem; the checks, the
			// tunnel and the stack's own state still follow, as with a refused row.
			try {
				await this.routes.sync(row.id);
			} catch (error) {
				this.d.onError(error);
			}
			await this.verifier.verify(row.id);
			await this.refreshTunnel();
			this.d.stacks.touch(row.name);
		});
		this.d.stacks.onDeleted(async (row) => {
			// A gateway failure here must not skip the Cloudflare cleanup below: it is reported and the deletion goes on.
			try {
				await this.routes.remove(row.id);
			} catch (error) {
				this.d.onError(error);
			}
			this.verifier.forget(row.id);
			this.d.db
				.delete(stackExposure)
				.where(eq(stackExposure.stackId, row.id))
				.run();
			this.d.db
				.delete(stackPendingChange)
				.where(eq(stackPendingChange.stackId, row.id))
				.run();
			// 3.11: the names go in Cloudflare too (DNS record, Access application, ingress) before their rows do.
			try {
				await this.hostnameCleanup?.(row.id);
			} catch (error) {
				this.d.onError(error);
			}
			this.d.db
				.delete(publicHostname)
				.where(eq(publicHostname.stackId, row.id))
				.run();
			await this.refreshTunnel();
		});
		void this.settle();
	}

	stop(): void {
		for (const off of this.unregister.splice(0)) off();
	}

	/** Every stack's route once, the routes of vanished stacks removed, the tunnel server brought up to date. */
	async settle(): Promise<void> {
		// One run at a time; a change that arrives meanwhile (the gateway reports its own changes) gets one more run.
		if (this.settling) {
			this.again = true;
			return;
		}
		this.settling = true;
		try {
			do {
				this.again = false;
				await this.routes.syncAll();
				await this.refreshTunnel();
			} while (this.again);
		} catch (error) {
			this.d.onError(error);
		} finally {
			this.settling = false;
		}
	}

	/** Hands the tunnel server's input to the gateway when it changed (3.11 calls this after it edits `public_hostname`). */
	async refreshTunnel(): Promise<void> {
		const gateway = this.d.gateway;
		const tunnel = this.d.tunnel;
		if (!gateway || !tunnel) return;
		// A public name of a service that has no address on neo-proxy yet (the stack was deployed before the name was added)
		// is served after the next deploy: say so instead of leaving a name that answers 404 for no visible reason.
		for (const h of this.d.db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.kind, "stack"))
			.all()) {
			if (!h.enabled || !h.stackId || !h.service) continue;
			const stack = this.d.stacks.store.byId(h.stackId);
			if (
				stack &&
				!this.d.ipam.forStack(stack.id).some((a) => a.service === h.service)
			)
				this.pending(stack, `${h.hostname} is served after the next deploy`);
		}
		const input = tunnelInput({
			db: this.d.db,
			store: this.d.stacks.store,
			ipam: this.d.ipam,
			...tunnel,
			machineRoute: (row) => this.machineRoute(row),
		});
		const key = JSON.stringify(input);
		// The same input as the last one: nothing to apply, but a call that comes while that apply is still pending waits for
		// it and sees its failure (a caller that adds a name must not report success for a config Caddy did not load).
		if (key === this.lastTunnel) return this.tunnelApply ?? undefined;
		// Remembered before the hand-over, not after: a change back to the previous input while this apply is still pending
		// must not be skipped as "unchanged" (the pending one would then stay loaded). A failed hand-over is forgotten, so
		// the next call tries again.
		this.lastTunnel = key;
		const apply = (async () => {
			try {
				await gateway.setTunnel(input);
			} catch (error) {
				if (this.lastTunnel === key) this.lastTunnel = null;
				throw error;
			}
		})();
		this.tunnelApply = apply;
		const done = () => {
			if (this.tunnelApply === apply) this.tunnelApply = null;
		};
		apply.then(done, done);
		return apply;
	}

	/**
	 * Every event of the machines service: the tunnel is rebuilt when the state or the reported address of a machine changed
	 * (a public name is served only while the machine runs at the pinned address), and not for the live numbers that make
	 * up most events.
	 */
	async machinesChanged(event: MachinesEvent): Promise<void> {
		let changed = false;
		const note = (m: { id: string; state: string; ip: string | null }) => {
			const key = `${m.state}|${m.ip ?? ""}`;
			if (this.machineSeen.get(m.id) !== key) {
				this.machineSeen.set(m.id, key);
				changed = true;
			}
		};
		if (event.kind === "upsert") note(event.machine);
		else if (event.kind === "snapshot") event.machines.forEach(note);
		else changed = true;
		// Before start() the policies are not registered and the gateway does not run: only the state is noted, start() builds
		// the first input from the then current machines.
		if (!changed || !this.started) return;
		try {
			await this.refreshTunnel();
		} catch (error) {
			this.d.onError(error);
		}
	}

	/** Where a public name leads now (`publicUpstream`), for the check of a public address. */
	publicUpstream(
		row: typeof publicHostname.$inferSelect,
	): RouteUpstream | null {
		return publicUpstream(
			{
				store: this.d.stacks.store,
				ipam: this.d.ipam,
				machineRoute: (target) => this.machineRoute(target),
			},
			row,
		);
	}

	/**
	 * The upstream of a machine's public name (see `machineUpstream`). Where the machines feature is off, or the machine is
	 * gone, a stored name is not published.
	 */
	private machineRoute(row: MachineTargetRow): RouteUpstream | null {
		return machineUpstream(
			this.d.gateway,
			this.d.machines?.byId(row.machineId),
			row,
		);
	}

	// ---- reads ----

	private summary(row: StackRow): {
		internalUrl: string | null;
		publicHostnames: string[];
		directPending?: boolean;
	} {
		const names = this.d.gateway?.names() ?? null;
		// on another box the direct port is the only way in: a list must not show it as open before a deploy has opened it
		const directPending =
			isElsewhere(row) &&
			row.direct !== null &&
			(row.deployedRev === null ||
				this.d.db
					.select()
					.from(stackPendingChange)
					.where(eq(stackPendingChange.stackId, row.id))
					.get() !== undefined);
		// Decision: the stack list shows one address chip, so `internalUrl` stays a single value: the first enabled name in
		// creation order (the stack's main address). The whole list is on `get()`.
		const first = this.routes.exposures(row.id).find((e) => e.enabled);
		return {
			internalUrl: names && first ? internalUrl(first.label, names) : null,
			publicHostnames: this.d.db
				.select()
				.from(publicHostname)
				.where(eq(publicHostname.stackId, row.id))
				.all()
				.map((h) => h.hostname),
			...(directPending ? { directPending } : {}),
		};
	}

	private require(name: string): StackRow {
		const row = this.d.stacks.store.byName(name);
		if (!row) throw new NeoError("NOT_FOUND", `No stack named ${name}`);
		return row;
	}

	async get(name: string): Promise<Exposure> {
		const row = this.require(name);
		const names = this.d.gateway?.names() ?? null;
		const configured = this.d.gateway
			? (await this.d.gateway.status()).configured
			: false;
		const routes = this.d.gateway?.routesOf("stack", row.id) ?? [];
		const held = this.d.ipam.forStack(row.id);
		// every name is a row (the wizard's and the upgrade's first name too); a row without a route has no address yet
		const internal: InternalName[] = this.routes.exposures(row.id).map((e) => {
			const route = routes.find((r) => ownerSlotOf(r.owner) === e.id);
			return {
				id: e.id,
				enabled: e.enabled,
				label: e.label,
				service: e.service,
				port: e.port,
				url: names ? internalUrl(e.label, names) : "",
				ip: held.find((a) => a.service === e.service)?.ip ?? null,
				access: e.access as RouteAccess,
				auth: route?.auth ?? e.auth,
				routeId: route?.id ?? null,
				check: (e.check as InternalName["check"]) ?? null,
			};
		});
		// a stack on another box is reached on that box's address
		const lanIp = this.d.stacks.boxAddress(row) ?? this.d.lanIp();
		// the decision of `onProxy`, as it was written when the name was saved (and cleared by the next deploy)
		const pending = this.d.db
			.select()
			.from(stackPendingChange)
			.where(eq(stackPendingChange.stackId, row.id))
			.get();
		return {
			gateway: configured,
			pendingDeploy: pending?.reason ?? null,
			internal,
			direct: row.direct
				? {
						enabled: true,
						service: row.direct.service,
						containerPort: row.direct.containerPort,
						hostPort: row.direct.hostPort,
						url: lanIp ? `http://${lanIp}:${row.direct.hostPort}` : "",
					}
				: null,
			lanAccess: row.lanAccess,
			hostnames: this.d.db
				.select()
				.from(publicHostname)
				.where(eq(publicHostname.stackId, row.id))
				.all()
				.map((h) => ({
					...hostnameView(h, row.name as StackName),
					...toldFields(this.d.db, h),
				})),
		};
	}

	// ---- changes ----

	private async assertService(name: string, service: string): Promise<void> {
		// throws where the services are not known, which is not a stack without this one
		const services = await this.d.stacks.knownServices(name);
		const found = services.find((s) => s.name === service);
		if (!found)
			throw new NeoError(
				"INVALID",
				`The stack has no service named ${service}`,
			);
		if (found.networkMode)
			throw new NeoError(
				"INVALID",
				`${service} uses network_mode ${found.networkMode}: it has no address of its own to publish`,
			);
	}

	private pending(row: StackRow, reason: string): void {
		this.d.db
			.insert(stackPendingChange)
			.values({ stackId: row.id, reason, at: this.d.clock() })
			.onConflictDoUpdate({
				target: stackPendingChange.stackId,
				set: { reason, at: this.d.clock() },
			})
			.run();
	}

	// ---- internal names ----

	/** The internal name with this row id of this stack, or NOT_FOUND (an id of another stack is not found either). */
	private nameRow(stackId: string, id: string) {
		const found = this.routes.exposure(stackId, id);
		if (!found)
			throw new NeoError("NOT_FOUND", "That internal name does not exist");
		return found;
	}

	/**
	 * A label is unique across all rows of all stacks (also switched-off ones) and across every route of the gateway,
	 * machines included. `own` is the row being saved, whose own row and route do not count. Refused now, not only when
	 * the route is put after a deploy.
	 */
	private assertLabelFree(row: StackRow, label: string, own?: string): void {
		const mine = own === undefined ? null : ownerOf(row.id, own);
		const taken = labelHolders(this.d.db, label).find(
			(h) => !(mine && sameOwner(h.owner, mine)),
		);
		if (!taken) return;
		throw new NeoError(
			"CONFLICT",
			taken.source === "name"
				? taken.owner.kind === "stack" && taken.owner.id === row.id
					? `This stack already uses the name ${label}`
					: `Another stack already uses the name ${label}`
				: `The name ${label} is already in use`,
		);
	}

	private validLabel(label: string): void {
		const parsed = GatewayLabel.safeParse(label);
		if (!parsed.success)
			throw new NeoError(
				"INVALID",
				parsed.error.issues[0]?.message ?? "That name is not valid",
			);
	}

	/** A label no name holds yet, asked before the stack that will take it exists (the App Store checks all before any). */
	assertNewLabel(label: string): void {
		this.validLabel(label);
		if (labelHolders(this.d.db, label).length > 0)
			throw new NeoError("CONFLICT", `The name ${label} is already in use`);
	}

	/** A direct port that is not neo's and not another stack's. */
	assertPortFree(hostPort: number, ownStackId?: string): void {
		// each computer has its own ports
		const own = ownStackId ? this.d.stacks.store.byId(ownStackId) : undefined;
		// neod's own listen on this server only; another box is asked what listens there before anything starts (D17)
		if (NEO_PORTS.has(hostPort) && !(own && isElsewhere(own)))
			throw new NeoError("INVALID", `Port ${hostPort} is used by neod itself`);
		const box = own?.box;
		const clash = this.d.stacks.store
			.list()
			.find(
				(s) =>
					s.id !== ownStackId &&
					s.box === box &&
					s.direct?.hostPort === hostPort,
			);
		if (clash)
			throw new NeoError(
				"CONFLICT",
				`Port ${hostPort} is already the direct port of ${clash.name}`,
			);
	}

	/** Whether the service is on neo-proxy as of the last deploy (the override published it and it has its address). */
	private onProxy(row: StackRow, published: Set<string>, service: string) {
		return (
			published.has(service) &&
			this.d.ipam.forStack(row.id).some((a) => a.service === service)
		);
	}

	/** A name is stored before its route: what the gateway would refuse there is refused here, or it stays stored. */
	private async assertLoginOffered(stored: RouteAuth | undefined) {
		if (!this.d.gateway)
			throw new NeoError("UNAVAILABLE", "The gateway is not enabled");
		await this.d.gateway.assertLoginOffered(stored);
	}

	/** The name of this stack that asks for sign-in with neod and leads to `service`; null: none does. */
	private loginName(
		stackId: string,
		service: string,
		except?: string,
	): string | null {
		return (
			this.d.db
				.select()
				.from(stackExposure)
				.where(eq(stackExposure.stackId, stackId))
				.all()
				.find(
					(r) => r.auth === "login" && r.service === service && r.id !== except,
				)?.label ?? null
		);
	}

	/**
	 * The other order of "no public address for anyone beside a sign-in" (`app-login/public-rules.ts`): a name gets the
	 * sign-in while such an address stands. It opens nothing, so a call that cannot carry the owner's step (an install)
	 * goes on; the panel's calls say it and ask.
	 */
	private sayPublicBeside(
		stackId: string,
		service: string,
		label: string,
		allow: AllowOpening | undefined,
	): void {
		const open = publicNamesOfService(this.d.db, stackId, service).find(
			(r) => r.enabled && (r.access as { mode?: unknown }).mode === "public",
		);
		if (!open || !allow) return;
		allow({
			what: `${open.hostname} is a public address for anyone and reaches this service, so visitors there get in without the sign-in of ${label}`,
			label,
			instead: `remove ${open.hostname} or put it behind Cloudflare Access first`,
		});
	}

	/** The name of this stack that asks for sign-in with neod and leads where the name `slot` leads; null: none does. */
	loginBeside(stackId: string, slot: string): string | null {
		const found = this.routes.exposure(stackId, slot);
		return found ? this.loginName(stackId, found.service, slot) : null;
	}

	async addInternal(
		input: InternalAddInput,
		options: { allow?: AllowOpening } = {},
	): Promise<Exposure> {
		const row = this.require(input.name);
		this.d.stacks.assertWeb(row.name);
		this.validLabel(input.label);
		await this.assertService(input.name, input.service);
		this.assertLabelFree(row, input.label);
		if (input.auth === "login") await this.assertLoginOffered(undefined);
		// everything the new name opens is said together, as for a change of one
		const opened: Opening[] = [];
		const note: AllowOpening | undefined =
			options.allow && ((opening) => opened.push(opening));
		const beside =
			(input.auth ?? "none") === "none"
				? this.loginName(row.id, input.service)
				: null;
		assertOpeningAllowed(
			beside
				? {
						what: `${beside} asks for sign-in with neod, and ${input.label} would reach the same service without it`,
						label: beside,
					}
				: null,
			note,
		);
		if (input.auth === "login")
			this.sayPublicBeside(row.id, input.service, input.label, note);
		// not for the neod desktop only: that is the owner
		if (input.auth !== "neo")
			assertOpeningAllowed(
				this.nameless(row.id, input.service, input.port, input.label),
				note,
			);
		const [first, ...rest] = opened;
		if (first) options.allow?.(together([first, ...rest]));
		const before = new Set(servedServices(this.d.db, row.id));
		const id = randomBytes(6).toString("hex");
		this.d.db
			.insert(stackExposure)
			.values({
				id,
				stackId: row.id,
				label: input.label,
				service: input.service,
				port: input.port,
				enabled: true,
				access: input.access ?? { kind: "any" },
				// a new name starts as `none` like every route did before the Desktop view
				auth: input.auth ?? "none",
				updatedAt: this.d.clock(),
			})
			.run();
		// Only the refusal of this name's own route undoes it; another name's trouble is reported, not ours.
		const refused = await this.syncSlot(row.id, id);
		// stored but not live keeps the name as it was asked for: taking it back would leave the old configuration served
		if (refused && !(refused.error instanceof NotLiveError)) {
			// a refused route (label taken at the gateway, address refused) leaves the stack as it was
			this.d.db.delete(stackExposure).where(eq(stackExposure.id, id)).run();
			await this.resync(row.id);
			throw refused.error;
		}
		// the service is not on neo-proxy yet: the next deploy gives it an address, then the route is put
		if (row.deployedRev !== null && !this.onProxy(row, before, input.service))
			this.pending(row, `the internal address ${input.label} needs a deploy`);
		this.d.stacks.touch(row.name);
		if (refused) throw refused.error;
		return this.get(input.name);
	}

	/** What a change of one name opens beside an address that asks for sign-in; null: nothing. */
	private openedByChange(
		stackId: string,
		previous: {
			id: string;
			label: string;
			service: string;
			port: number;
			enabled: boolean;
			auth: string;
		},
		next: { service: string; port: number; enabled: boolean },
		auth: string,
	): Opening | null {
		if (previous.auth === "login")
			return next.service === previous.service
				? null
				: {
						what: `${previous.label} asks for sign-in with neod, and this takes it off the service ${previous.service}`,
						label: previous.label,
					};
		// a name that is switched off reaches nothing: switching it on is looked at then
		if (auth !== "none" || !next.enabled) return null;
		const reachesMore =
			previous.auth !== "none" ||
			next.service !== previous.service ||
			next.port !== previous.port ||
			!previous.enabled;
		if (!reachesMore) return null;
		const beside = this.loginName(stackId, next.service, previous.id);
		return beside
			? {
					what: `${beside} asks for sign-in with neod, and ${previous.label} would reach the same service without it`,
					label: beside,
				}
			: null;
	}

	async updateInternal(
		input: InternalUpdateInput,
		options: { allow?: AllowOpening } = {},
	): Promise<Exposure> {
		const row = this.require(input.name);
		const previous = this.nameRow(row.id, input.id);
		// before anything is written: a name that is switched off has no route that would refuse it later
		assertStaysProtected(previous.auth, input.auth);
		if (!options.allow)
			assertNoGuestsLetIn(
				this.d.db,
				ownerOf(row.id, previous.id),
				previous.auth,
				input.auth,
			);
		if (input.auth === "login") await this.assertLoginOffered(previous.auth);
		const next = {
			label: input.label ?? previous.label,
			service: input.service ?? previous.service,
			port: input.port ?? previous.port,
			enabled: input.enabled ?? previous.enabled,
			access: input.access ?? previous.access,
		};
		if (next.enabled || next.label !== previous.label) {
			this.validLabel(next.label);
			this.assertLabelFree(row, next.label, previous.id);
		}
		if (next.enabled) await this.assertService(input.name, next.service);
		if (
			(input.auth ?? previous.auth) === "login" &&
			storedClient(this.d.db, ownerOf(row.id, previous.id))?.policy.tellApp ===
				true
		)
			this.assertMayTell(row.id, previous, next);
		// everything the change opens is said together: one refusal names all of it, and one password covers it
		const opened: Opening[] = [];
		const note: AllowOpening | undefined =
			options.allow && ((opening) => opened.push(opening));
		assertOpeningAllowed(
			this.openedByChange(row.id, previous, next, input.auth ?? previous.auth),
			note,
		);
		assertOpeningAllowed(
			this.namelessByChange(row.id, previous, next, input.auth),
			note,
		);
		const signsIn = (input.auth ?? previous.auth) === "login";
		if (
			signsIn &&
			(previous.auth !== "login" || next.service !== previous.service)
		)
			this.sayPublicBeside(row.id, next.service, next.label, note);
		const guests = guestsOpening(
			this.d.db,
			{ owner: ownerOf(row.id, previous.id), label: previous.label },
			previous.auth,
			input.auth,
		);
		if (guests) note?.(guests);
		const [first, ...rest] = opened;
		if (first) options.allow?.(together([first, ...rest]));
		const before = new Set(servedServices(this.d.db, row.id));
		const moved =
			next.service !== previous.service || next.port !== previous.port;
		const owner = ownerOf(row.id, previous.id);
		let oldId: (() => void) | null = null;
		let oldRoute: typeof gatewayRoute.$inferSelect | undefined;
		// One transaction: the name never leads elsewhere under the id its passes had. The route built from the old place
		// goes with it, so that nothing is told there under the new id; the sync below puts the new one.
		const asRead = (of: typeof next) =>
			JSON.stringify([of.label, of.service, of.port, of.enabled, of.access]);
		this.d.db.transaction((tx) => {
			// `previous` was read before the wait on Docker: a change made meanwhile is not written over with what it read
			const stands = tx
				.select()
				.from(stackExposure)
				.where(eq(stackExposure.id, previous.id))
				.get();
			if (!stands || asRead(stands) !== asRead(previous))
				throw new NeoError(
					"CONFLICT",
					`${previous.label} was changed meanwhile. Look at it again and repeat the change.`,
				);
			tx.update(stackExposure)
				// auth is written only when the call gave it: `previous` was read before the wait on Docker, and a setAuth that
				// narrowed the name meanwhile must not be put back to the stale value (omitted: the choice stays, through a
				// switch-off and on and through a rollback)
				.set({
					...next,
					...(input.auth !== undefined ? { auth: input.auth } : {}),
					updatedAt: this.d.clock(),
				})
				.where(eq(stackExposure.id, previous.id))
				.run();
			// here and not where the route is put: a stack's upstream is its container's address, which a deploy changes too
			if (!moved) return;
			// guests lose the address in the same step, also one without rules of a sign-in
			oldId = renewClient(
				this.d.db,
				"stack",
				row.id,
				previous.id,
				this.d.clock,
			);
			if (!storedClient(this.d.db, owner)) return;
			const its = and(
				eq(gatewayRoute.ownerKind, "stack"),
				eq(gatewayRoute.ownerRef, row.id),
				eq(gatewayRoute.ownerSlot, previous.id),
			);
			oldRoute = tx.select().from(gatewayRoute).where(its).get();
			tx.delete(gatewayRoute).where(its).run();
		});
		// the sync puts a route that was taken away above again, under what the name already was
		const refused = await this.syncSlot(row.id, previous.id, oldRoute?.auth);
		if (refused && !(refused.error instanceof NotLiveError)) {
			// a refused route leaves the name as it was: every column the update changed. Auth is compare-and-set: it goes back
			// only when the call set it and the stored value is still the one this call wrote, so a narrowing that happened
			// meanwhile through setAuth is not undone.
			try {
				const stored = this.routes.exposure(row.id, previous.id);
				const now = this.d.db
					.select()
					.from(stackExposure)
					.where(eq(stackExposure.id, previous.id))
					.get();
				// only what this change wrote is taken back: a change made meanwhile stays, with the id and the route it made
				if (now && asRead(now) === asRead(next)) {
					this.d.db
						.update(stackExposure)
						.set({
							label: previous.label,
							service: previous.service,
							port: previous.port,
							enabled: previous.enabled,
							access: previous.access,
							// a switch to `login` stays stored: putting the old value back would open it, and needs more than this
							...(input.auth !== undefined &&
							input.auth !== "login" &&
							stored?.auth === input.auth
								? { auth: previous.auth }
								: {}),
							updatedAt: previous.updatedAt,
						})
						.where(eq(stackExposure.id, previous.id))
						.run();
					this.d.db.transaction((tx) => {
						(oldId as (() => void) | null)?.();
						if (oldRoute)
							tx.insert(gatewayRoute)
								.values(oldRoute)
								.onConflictDoNothing()
								.run();
					});
				}
			} catch (restoreError) {
				// the freed label was taken meanwhile (unique index): report it, the refusal below stays the answer
				this.d.onError(restoreError);
			}
			// the route may already carry the refused values (stored, but Caddy did not load them): put the old ones back
			await this.resync(row.id);
			throw refused.error;
		}
		if (
			next.enabled &&
			row.deployedRev !== null &&
			!this.onProxy(row, before, next.service)
		)
			this.pending(row, `the internal address ${next.label} needs a deploy`);
		this.d.stacks.touch(row.name);
		// A name that leads elsewhere must not stay in Caddy as it was, also when it has no address at its new place yet
		// and the sync found nothing to put.
		if (moved && this.d.gateway) {
			const applied = await this.d.gateway.apply();
			if (!applied.ok)
				throw new NeoError(
					"UNAVAILABLE",
					`Saved, but the gateway could not load it, so ${previous.label} may still lead where it led before. Where it asked for sign-in, nobody gets in there until it has loaded; where it was open, it stays open: ${applied.message ?? "Caddy did not load the configuration"}`,
				);
		}
		if (refused) throw refused.error;
		return this.get(input.name);
	}

	/**
	 * A told name that changes what it leads to, or gets its sign-in back, begins to tell the app there: refused where the
	 * sign-in settings would refuse to switch that on.
	 */
	private assertMayTell(
		stackId: string,
		previous: { id: string; service: string; port: number; auth: string },
		next: { service: string; port: number },
	): void {
		const back = previous.auth !== "login";
		if (
			!back &&
			next.service === previous.service &&
			next.port === previous.port
		)
			return;
		const open =
			back &&
			publicNamesOfService(this.d.db, stackId, next.service).find(
				(name) =>
					name.enabled &&
					name.port === next.port &&
					(name.access as { mode?: unknown }).mode === "public",
			);
		if (open) throw new NeoError("INVALID", toldBesideAnyone(open.hostname));
		assertNoGuestLeftNameless(
			this.d.db,
			this.d.gateway?.routes() ?? [],
			{ stack: stackId, service: next.service, port: next.port },
			{
				owner: ownerOf(stackId, previous.id),
				auth: previous.auth as RouteAuth,
			},
		);
	}

	/** The owner's step for a way to this port of a service that tells nobody, beside one that tells the app. */
	private nameless(
		stackId: string,
		service: string,
		port: number,
		at: string,
		slot?: string,
	): Opening | null {
		return toldOpening(
			this.d.db,
			this.d.gateway?.routes() ?? [],
			{ stack: stackId, service, port },
			at,
			slot === undefined ? {} : { owner: { kind: "stack", id: stackId, slot } },
		);
	}

	/** What a change of one name leaves without a told name; null: nothing. */
	private namelessByChange(
		stackId: string,
		previous: {
			id: string;
			label: string;
			service: string;
			port: number;
			enabled: boolean;
			auth: string;
		},
		next: { label: string; service: string; port: number; enabled: boolean },
		wanted: RouteAuth | undefined,
	): Opening | null {
		const auth = wanted ?? previous.auth;
		const moved =
			next.service !== previous.service || next.port !== previous.port;
		const tells =
			previous.auth === "login" &&
			storedClient(this.d.db, ownerOf(stackId, previous.id))?.policy.tellApp ===
				true;
		// (taking it off the service is asked about already)
		if (tells)
			return next.service === previous.service && next.port !== previous.port
				? {
						what: `${previous.label} tells its app who signed in. Pointed at another port it no longer does where it led, and the app may treat a visitor as its owner`,
						label: previous.label,
						refusal: 'switch "Tell the app" off first, or leave it as it is',
					}
				: null;
		// one that is off, or for the desktop only, lets nobody else in
		if (!next.enabled || auth === "neo") return null;
		if (!moved && previous.enabled && previous.auth !== "neo") return null;
		return this.nameless(
			stackId,
			next.service,
			next.port,
			next.label,
			previous.id,
		);
	}

	async removeInternal(
		input: InternalRemoveInput,
		{ allow }: { allow?: AllowOpening } = {},
	): Promise<Exposure> {
		const row = this.require(input.name);
		const previous = this.nameRow(row.id, input.id);
		assertOpeningAllowed(
			previous.auth === "login"
				? {
						what: `${previous.label} asks for sign-in with neod, and an address made after it would be open`,
						label: previous.label,
					}
				: null,
			allow,
		);
		const before = new Set(servedServices(this.d.db, row.id));
		const wasOnProxy = this.onProxy(row, before, previous.service);
		this.d.db
			.delete(stackExposure)
			.where(eq(stackExposure.id, previous.id))
			.run();
		// the row is gone either way; only a failure to take its own route down is the caller's
		const refused = await this.syncSlot(row.id, previous.id);
		if (refused) throw refused.error;
		// the published set shrinks when no other name or public name needs the service: the override changes with a deploy
		if (
			previous.enabled &&
			row.deployedRev !== null &&
			wasOnProxy &&
			!servedServices(this.d.db, row.id).includes(previous.service)
		)
			this.pending(
				row,
				`the internal address ${previous.label} is removed by a deploy`,
			);
		this.d.stacks.touch(row.name);
		return this.get(input.name);
	}

	/**
	 * Syncs the stack's routes after a change to one name (`slot`). Returns the error of that name's own route, or null:
	 * the other names are synced all the same and their failures are only reported (onError, and attention).
	 */
	private async syncSlot(
		stackId: string,
		slot: string,
		/** What the name of this slot was, where its route was taken away for a move. */
		stored?: RouteAuth,
	): Promise<{ error: unknown } | null> {
		try {
			const { failed } = await this.routes.sync(stackId, slot, stored);
			return failed.has(slot) ? { error: failed.get(slot) } : null;
		} catch (error) {
			return { error };
		}
	}

	/** After a rollback: the routes follow the rows again. A failure here is reported, the original error is the answer. */
	private async resync(stackId: string): Promise<void> {
		try {
			await this.routes.sync(stackId);
		} catch (error) {
			this.d.onError(error);
		}
	}

	/**
	 * Who may open one internal name of the stack (`slot` is its row id). The choice is written to the row first, because
	 * the route is built from it (a later sync would otherwise put the old choice back), then to the live route.
	 */
	async setAuth(
		stackId: string,
		slot: string,
		auth: RouteAuth,
		/**
		 * `widen`: the caller may take the name off `login`, or has said that the guests get in with it (it has had the
		 * owner's password step). `allow`: that step, for a sign-in that lets more in (`Gateway.confirmSignIn`).
		 */
		options: { widen?: boolean; allow?: AllowOpening } = {},
	): Promise<void> {
		const gateway = this.d.gateway;
		const row = this.d.stacks.store.byId(stackId);
		if (!gateway || !row) throw new NeoError("NOT_FOUND", "No such stack");
		const exposure = this.routes.exposure(stackId, slot);
		const route = gateway
			.routesOf("stack", stackId)
			.find((r) => ownerSlotOf(r.owner) === slot);
		if (!exposure || !route)
			throw new NeoError("NOT_FOUND", `${row.name} has no such internal name`);
		// before the row is written: a sync in between would build the route from it, without asking
		if (!options.widen) assertStaysProtected(exposure.auth, auth);
		if (auth === "login") {
			await gateway.assertLoginOffered(route.auth);
			if (route.auth !== "login")
				gateway.confirmSignIn(route, route.auth, options.allow, options.widen);
		}
		this.d.db
			.update(stackExposure)
			.set({ auth, updatedAt: this.d.clock() })
			.where(
				and(eq(stackExposure.id, slot), eq(stackExposure.stackId, stackId)),
			)
			.run();
		try {
			await gateway.setRouteAuth(route.id, auth, {
				...options,
				confirmed: true,
			});
		} catch (error) {
			// The route took the new value but Caddy did not load it (setRouteAuth says so for a narrowing): keep the row, or
			// the next sync would widen the route again. Decision: the route with this id (the one just changed).
			const stored = gateway.routes().find((r) => r.id === route.id);
			if (stored?.auth === auth) throw error;
			this.d.db
				.update(stackExposure)
				.set({ auth: exposure.auth, updatedAt: exposure.updatedAt })
				.where(eq(stackExposure.id, slot))
				.run();
			throw error;
		}
		this.d.stacks.touch(row.name);
	}

	async setDirect(
		input: SetDirectInput,
		{ allow }: { allow?: AllowOpening } = {},
	): Promise<Exposure> {
		const row = this.require(input.name);
		const now = this.d.clock();
		if (!input.enabled) {
			this.d.stacks.store.update(row.id, { direct: null }, now);
			if (row.direct)
				this.pending(row, "the direct port is removed by a deploy");
		} else {
			this.assertPortFree(input.hostPort, row.id);
			await this.assertService(input.name, input.service);
			// the same port of the same service on another number reaches nothing it did not before
			const reachesMore =
				row.direct?.service !== input.service ||
				row.direct.containerPort !== input.containerPort;
			const beside = reachesMore ? this.loginName(row.id, input.service) : null;
			const nameless = reachesMore
				? this.nameless(
						row.id,
						input.service,
						input.containerPort,
						`port ${input.hostPort}`,
					)
				: null;
			// the one password covers both sentences
			const found = beside
				? {
						what: `${beside} asks for sign-in with neod, and a direct port reaches the same service without it`,
						label: beside,
					}
				: null;
			const opened = [found, nameless].filter((o) => o !== null);
			const [first, ...rest] = opened;
			assertOpeningAllowed(first ? together([first, ...rest]) : null, allow);
			this.d.stacks.store.update(
				row.id,
				{
					direct: {
						service: input.service,
						containerPort: input.containerPort,
						hostPort: input.hostPort,
					},
				},
				now,
			);
			this.pending(row, `the direct port ${input.hostPort} needs a deploy`);
			// the word about ports neod cannot see was about the stack without this one
			forgetPortsWord(this.d.db, "stack", row.id);
			forgetPublicPortsWord(this.d.db, row.id);
		}
		this.d.stacks.touch(row.name);
		return this.get(input.name);
	}

	async setLanAccess(input: SetLanAccessInput): Promise<Exposure> {
		const row = this.require(input.name);
		if (input.enabled) this.d.stacks.assertWeb(row.name);
		if (row.lanAccess !== input.enabled) {
			this.d.stacks.store.update(
				row.id,
				{ lanAccess: input.enabled },
				this.d.clock(),
			);
			this.pending(row, "the LAN access changes the stack's networks");
		}
		this.d.stacks.touch(row.name);
		return this.get(input.name);
	}

	// ---- attention ----

	attention(): AttentionItem[] {
		const items: AttentionItem[] = [];
		for (const row of this.d.stacks.store.list()) {
			const href = stackHref(row.name);
			const publishingHref = stackHref(row.name, "publishing");
			const mismatch = this.verifier.problems().get(row.id);
			if (mismatch)
				items.push({
					id: `stack-route-mismatch:${row.name}`,
					level: "warn",
					title: `${row.name}: the address of the published service changed`,
					detail: `${mismatch}. Deploy the stack again to put it right.`,
					href: publishingHref,
				});
			const refused = this.routes.problems(row.id);
			if (refused.length > 0)
				items.push({
					id: `stack-route-refused:${row.name}`,
					level: "warn",
					title: `${row.name}: an internal name could not be put`,
					detail: `${refused.join("; ")}.`,
					href: publishingHref,
				});
			const pending = this.d.db
				.select()
				.from(stackPendingChange)
				.where(eq(stackPendingChange.stackId, row.id))
				.get();
			if (pending)
				items.push({
					id: `stack-pending-change:${row.name}`,
					level: "warn",
					title: `${row.name} needs a deploy`,
					detail: `${pending.reason[0]?.toUpperCase() ?? ""}${pending.reason.slice(1)}.`,
					href,
				});
		}
		return items;
	}
}

function hostnameView(
	row: typeof publicHostname.$inferSelect,
	stack: StackName,
): PublicHostname {
	const zone = row.zone;
	const label = row.hostname.endsWith(`.${zone}`)
		? row.hostname.slice(0, -(zone.length + 1))
		: row.hostname;
	return {
		label,
		zone,
		service: row.service ?? "",
		port: row.port ?? 0,
		access: row.access as PublicHostname["access"],
		id: row.id,
		hostname: row.hostname,
		stack,
		machine: null,
		target: null,
		enabled: row.enabled,
		dns: row.dnsState as PublicHostname["dns"],
		lastCheck: (row.lastCheck as PublicHostname["lastCheck"]) ?? null,
	};
}

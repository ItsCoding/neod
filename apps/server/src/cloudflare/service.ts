import { randomUUID } from "node:crypto";
import {
	type AccessDefaultsInput,
	AccessPolicy,
	type AttentionItem,
	type CloudflareStatus,
	DnsLabel,
	type GatewayRoute,
	type HealthFinding,
	type HealthFixInput,
	type HealthReport,
	type HostnameSpec,
	type HostnameTestResult,
	type HostnameUpdateInput,
	type IdentityProvider,
	type IdentityProviderList,
	type MachineTarget,
	NeoError,
	PANEL_GATE_NO_LOGIN_METHODS,
	type PanelPublishInput,
	type PublicHostname,
	type SetDefaultIdpsResult,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import { assertNotTheMethodsName } from "../app-login/public/cf-method.js";
import {
	createAccessAudiences,
	publicAudience,
	publicName,
} from "../app-login/public-names.js";
import {
	assertPublicNameAllowed,
	assertPublicNameRemovable,
	type PublicState,
} from "../app-login/public-rules.js";
import {
	planTellApp,
	renewedAudience,
	stateOfRow,
	toldFields,
} from "../app-login/public-tell.js";
import { assertNoGuestLeftNamelessByName } from "../app-login/told.js";
import type { Db } from "../db/open.js";
import { appPublic, publicHostname } from "../db/schema.js";
import {
	type AllowOpening,
	askedOnce,
	assertOpeningAllowed,
	type Opening,
	together,
} from "../gateway/routes.js";
import type { SecretStore } from "../secrets/store.js";
import * as access from "./access.js";
import { createJwtVerifier, type JwtVerifier } from "./access-jwt.js";
import {
	type CloudflareClient,
	CloudflareError,
	createCloudflareClient,
} from "./client.js";
import * as dns from "./dns.js";
import { evaluate, type RowFacts, tokenInvalidFinding } from "./findings.js";
import { createGuard, type Guard } from "./guard.js";
import { HEALTH_MAX_AGE_MS, probeToken } from "./health.js";
import { morePeople } from "./more-people.js";
import { collect } from "./report.js";
import {
	type CloudflareSettings,
	REQUIRED_SCOPES,
	type RequiredScope,
	readCloudflareSettings,
	SCOPE_LABEL,
	writeCloudflareSettings,
} from "./settings.js";
import * as tunnel from "./tunnel.js";

// The Cloudflare side of publishing (3.11): the management token (sealed, never returned), the remote-managed tunnel, DNS
// records for public names, Access applications, and the panel's publish gate (3.12). Every write passes the guard and
// goes in an order that never leaves a name public without its policy; a step that fails undoes the earlier ones.

export const TOKEN_SECRET = "cloudflare/api-token";
export const TUNNEL_TOKEN_SECRET = "cloudflare/tunnel-token";
const RECONCILE_MS = 10 * 60 * 1000;
/** How many of the health report's findings Home lists; the rest are one "more" item. */
const MAX_HEALTH_ITEMS = 8;
export const HOOKS_LABEL = "neo-hooks";
export const DEFAULT_PANEL_LABEL = "dev-host";

/** What 3.12's cloudflared unit offers the service: the token file, the unit and its state. */
export interface TunnelProcess {
	writeToken(token: string): void | Promise<void>;
	removeToken(): void | Promise<void>;
	/** Whether the token file is there: without it the unit does not start. */
	hasToken(): boolean;
	restart(): Promise<void>;
	stop(): Promise<void>;
	/** The tail of cloudflared's log file. */
	logs(lines: number): Promise<string[]>;
	/** Whether the unit is active and cloudflared says it is ready. */
	status(): Promise<{
		active: boolean;
		ready: boolean;
		version: string | null;
	}>;
}

/** How a call may open a name beside an app's sign-in; without it such a change is refused. */
export interface OpeningStep {
	allow?: AllowOpening | undefined;
}

export interface CloudflareServiceOptions {
	db: Db;
	secrets: SecretStore;
	clock: () => number;
	gateway:
		| {
				names(): { base: string; sub: string } | null;
				/** The home addresses, to tell which apps ask for sign-in with neod. */
				routes?(): GatewayRoute[];
		  }
		| undefined;
	/** The tunnel server's input is rebuilt from `public_hostname` and handed to Caddy. */
	refreshTunnel: () => Promise<void>;
	/** Writes the gateway's configuration again, for what changed without changing the tunnel's routes. */
	reapply?: () => Promise<unknown>;
	/** `NEO_CLOUDFLARE_API`. */
	api: string;
	/** `NEO_CLOUDFLARE_ACCESS_CERTS`: the caller passes it only when `api` is not Cloudflare's own. */
	certsUrl?: string | undefined;
	/** Caddy's `tunnel` server port (the one service every ingress entry points at). */
	caddyPort: number;
	/** The stack rows, to find a stack and the stacks that use webhook mode. */
	stacks: {
		byName(name: string): { id: string; name: string } | null;
		byId(id: string): { id: string; name: string } | null;
		list(): Array<{ id: string; autoDeploy: { mode: string } }>;
	};
	/** The services a stack's compose model has (a public name needs a real one). */
	services?: (stack: string) => Promise<string[]>;
	/**
	 * The machines (VM publishing): a machine's public name is stored with its UUID, so a rename keeps it. Without this option
	 * no machine name can be made, and the machine names that exist are not listed.
	 */
	machines?: {
		byName(name: string): { id: string; name: string } | undefined;
		byId(id: string): { id: string; name: string } | undefined;
		/**
		 * The checks every upstream at a machine's reported address passes (the machine runs and reports an address, it can be
		 * the machine's own, private and outside the Docker networks, the gateway's policies accept it). Returns the address to
		 * pin and, when the owner's acknowledgement let the router / a nameserver address through, what it let through (for the
		 * audit row). NOT_FOUND for an unknown machine; any other refusal is a NeoError.
		 */
		assertUpstream(
			machineId: string,
			port: number,
			scheme: "http" | "https",
			acknowledged: boolean,
		): Promise<{ host: string; overridden: string | null }>;
		/**
		 * Whether the machine list was read at least once. Before that `byId` knows nothing (libvirt was not reachable at
		 * boot), which says nothing about the machines: no name may be dropped for being "orphaned" until this is true.
		 */
		loaded(): boolean;
	};
	process?: TunnelProcess;
	fetch?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	/** `METHOD path status`, never a header or body. */
	log?: (line: string) => void;
	audit: (action: string, target?: string) => void;
	onError: (error: unknown) => void;
	/** Tests: replaces the JWT verifier. */
	verifierFor?: (teamDomain: string) => JwtVerifier;
	reconcileMs?: number;
}

type HostRow = typeof publicHostname.$inferSelect;

const fail = (error: unknown): never => {
	if (error instanceof NeoError) throw error;
	if (error instanceof CloudflareError) {
		const code =
			error.status === 401 || error.status === 403
				? "FORBIDDEN"
				: error.status === 409
					? "CONFLICT"
					: error.status >= 400 && error.status < 500 && error.status !== 429
						? "INVALID"
						: "UNAVAILABLE";
		throw new NeoError(code, `Cloudflare: ${error.message}`);
	}
	throw error;
};

/** The sentence for an error that is reported per name (never a stack trace or a header). */
const messageOf = (error: unknown): string =>
	error instanceof NeoError
		? error.message
		: error instanceof CloudflareError
			? `Cloudflare: ${error.message}`
			: "Cloudflare could not be reached";

export class CloudflareService {
	private lastTunnelState: tunnel.TunnelConnections | null = null;
	private lastTunnelAt = 0;
	private lastError: string | null = null;
	private timer: ReturnType<typeof setInterval> | undefined;
	private chain: Promise<unknown> = Promise.resolve();
	private verifiers = new Map<string, JwtVerifier>();
	/** Machine rows whose machine was missing in the last reconcile pass (in memory: a restart starts counting again). */
	private readonly orphanSuspects = new Set<string>();
	/** Enabled machine rows the sweep kept although their machine looks missing: said once per row, not on every pass. */
	private readonly orphanKeptSaid = new Set<string>();
	private sweepSkipLogged = false;
	/** Machine ids with an `addMachineHostname` that is queued or running (its row may not exist yet). */
	private readonly addsInFlight = new Map<string, number>();

	constructor(private readonly o: CloudflareServiceOptions) {}

	// ---- plumbing ----

	private settings(): CloudflareSettings {
		return readCloudflareSettings(this.o.db);
	}

	private save(next: CloudflareSettings): void {
		writeCloudflareSettings(this.o.db, next, this.o.clock());
	}

	private patch(change: Partial<CloudflareSettings>): CloudflareSettings {
		const next = { ...this.settings(), ...change };
		this.save(next);
		return next;
	}

	/** One write at a time: the steps of a hostname must not interleave with another's ingress put. */
	private serial<T>(fn: () => Promise<T>): Promise<T> {
		const run = this.chain.then(fn, fn);
		this.chain = run.catch(() => undefined);
		return run;
	}

	private tokenValue(): string | null {
		if (!this.o.secrets.available) return null;
		return this.o.secrets.get(TOKEN_SECRET)?.reveal() ?? null;
	}

	get hasToken(): boolean {
		return this.o.secrets.available && this.o.secrets.has(TOKEN_SECRET);
	}

	/** The last four characters of the stored management token: all the page shows of it. */
	private tokenLast4(): string | null {
		if (!this.hasToken) return null;
		const token = this.o.secrets.get(TOKEN_SECRET)?.reveal();
		return token && token.length >= 4 ? token.slice(-4) : null;
	}

	private client(tokenOverride?: string): CloudflareClient {
		return createCloudflareClient({
			token: () => {
				const t = tokenOverride ?? this.tokenValue();
				if (!t) throw new NeoError("UNAVAILABLE", "No Cloudflare token is set");
				return t;
			},
			base: this.o.api,
			fetch: this.o.fetch,
			sleep: this.o.sleep,
			log: this.o.log,
		});
	}

	private names() {
		return this.o.gateway?.names() ?? null;
	}

	private requireNames(): { base: string; sub: string } {
		const names = this.names();
		if (!names)
			throw new NeoError(
				"UNAVAILABLE",
				"Set the base domain in Settings > Network first: public names are one level below it",
			);
		return names;
	}

	/** The guard for the configured account, zone and tunnel. */
	private guard(s: CloudflareSettings = this.settings()): Guard {
		const names = this.requireNames();
		if (!s.account || !s.zone)
			throw new NeoError("UNAVAILABLE", "Cloudflare is not set up yet");
		return createGuard({
			accountId: s.account.id,
			zoneId: s.zone.id,
			base: names.base,
			sub: names.sub,
			tunnelId: s.tunnel?.id ?? null,
		});
	}

	/** Writes are allowed with a recent healthy token only (a stale result is checked again first). */
	private async writable(
		need: RequiredScope[],
		{ olderCheckWillDo = false } = {},
	): Promise<{ s: CloudflareSettings; client: CloudflareClient }> {
		if (!this.hasToken)
			throw new NeoError("UNAVAILABLE", "Set the Cloudflare token first");
		let s = this.settings();
		const h = s.health;
		const stale =
			!h ||
			(!olderCheckWillDo && this.o.clock() - h.checkedAt > HEALTH_MAX_AGE_MS);
		if (stale) {
			await this.checkHealth();
			s = this.settings();
		}
		const health = s.health;
		if (!health?.valid)
			throw new NeoError("FORBIDDEN", "The Cloudflare token is not valid");
		const missing = need.filter((n) => health.missing.includes(n));
		if (missing.length > 0)
			throw new NeoError(
				"FORBIDDEN",
				`The Cloudflare token lacks: ${missing.map((m) => SCOPE_LABEL[m]).join("; ")}`,
			);
		return { s, client: this.client() };
	}

	private deps(
		s: CloudflareSettings,
		client: CloudflareClient,
	): {
		guard: Guard;
		dns: dns.DnsDeps;
		tunnel: tunnel.TunnelDeps;
		access: access.AccessDeps;
	} {
		const guard = this.guard(s);
		const accountId = (s.account as { id: string }).id;
		const zoneId = (s.zone as { id: string }).id;
		return {
			guard,
			dns: { client, guard, zoneId },
			tunnel: { client, guard, accountId },
			access: { client, guard, accountId },
		};
	}

	/**
	 * The Access calls for a module of its own (neod's login method), one write at a time with the service's, with a token
	 * checked for `need`.
	 */
	withAccess<T>(
		need: RequiredScope[],
		run: (d: access.AccessDeps) => Promise<T>,
	): Promise<T> {
		return this.serial(async () => {
			const { s, client } = await this.writable(need);
			return run(this.deps(s, client).access);
		});
	}

	/** The same for calls that only read: beside the writes, which a slow read must not hold up. */
	async readAccess<T>(
		need: RequiredScope[],
		run: (d: access.AccessDeps) => Promise<T>,
	): Promise<T> {
		// an older check of the key will do: a new one would write beside the writes, and Cloudflare refuses a bad key
		const { s, client } = await this.writable(need, { olderCheckWillDo: true });
		return run(this.deps(s, client).access);
	}

	/**
	 * Before a login method is added: where the owner never chose the default login methods, the One-time PIN counts only
	 * while it is the account's only one. It is stored, so that the names which follow the default keep it.
	 */
	keepDefaultIdps(live: readonly { id: string; type: string }[]): void {
		const s = this.settings();
		if (s.idps.defaultIds !== null) return;
		const ids = access.legacyDefault(live as IdentityProvider[]);
		if (ids) this.patch({ idps: { ...s.idps, defaultIds: ids } });
	}

	// ---- token ----

	/** Probes the token and stores the answer; returns it. A network error leaves the earlier answer. */
	async checkHealth(): Promise<CloudflareSettings> {
		try {
			const probed = await probeToken(
				this.client(),
				this.names()?.base ?? null,
			);
			const s = this.settings();
			return this.patch({
				account: probed.account ?? s.account,
				zone: probed.zone ?? s.zone,
				health: {
					valid: probed.valid,
					missing: probed.missing,
					checkedAt: this.o.clock(),
				},
			});
		} catch (error) {
			this.lastError =
				error instanceof Error ? error.message : "Cloudflare check failed";
			throw error;
		}
	}

	/** Verify, seal, audit. A token that does not verify is INVALID and nothing is stored. */
	async setToken(token: string): Promise<CloudflareStatus> {
		const trimmed = token.trim();
		if (!this.o.secrets.available)
			throw new NeoError("UNAVAILABLE", "The secret key is not loaded");
		let probed: Awaited<ReturnType<typeof probeToken>>;
		try {
			probed = await probeToken(
				this.client(trimmed),
				this.names()?.base ?? null,
			);
		} catch (error) {
			return fail(error);
		}
		if (!probed.valid)
			throw new NeoError("INVALID", "Cloudflare does not accept that token");
		this.o.secrets.put(TOKEN_SECRET, trimmed);
		this.patch({
			account: probed.account,
			zone: probed.zone,
			health: {
				valid: true,
				missing: probed.missing,
				checkedAt: this.o.clock(),
			},
		});
		this.o.audit("cloudflare.token.set");
		return this.status();
	}

	async removeToken(): Promise<void> {
		this.o.secrets.delete(TOKEN_SECRET);
		this.patch({ health: null });
		this.o.audit("cloudflare.token.removed");
	}

	// ---- tunnel ----

	async createTunnel(name: string): Promise<CloudflareStatus> {
		return this.serial(async () => {
			const { s, client } = await this.writable([
				"tunnel_edit",
				"zone_read",
				"dns_edit",
			]);
			const d = this.deps(s, client);
			if (s.tunnel && s.tunnel.name !== name)
				throw new NeoError(
					"CONFLICT",
					`This host already has the tunnel ${s.tunnel.name}`,
				);
			try {
				const ensured = await tunnel.ensureTunnel(d.tunnel, name);
				const withTunnel = this.patch({
					tunnel: { id: ensured.id, name },
					ingressHash: null,
				});
				const guard = this.guard(withTunnel);
				const td = { ...d.tunnel, guard };
				const token = await tunnel.tunnelToken(td, ensured.id);
				this.o.secrets.put(TUNNEL_TOKEN_SECRET, token);
				await this.o.process?.writeToken(token);
				await this.putIngressFromRows(td, ensured.id);
				await this.o.refreshTunnel();
				await this.o.process?.restart();
			} catch (error) {
				return fail(error);
			}
			this.o.audit("cloudflare.tunnel.created", name);
			return this.status();
		});
	}

	async restartTunnel(): Promise<void> {
		if (!this.o.process)
			throw new NeoError(
				"UNAVAILABLE",
				"The tunnel is not managed on this host",
			);
		await this.o.process.restart();
		this.o.audit("cloudflare.tunnel.restarted");
	}

	/**
	 * What the connectivity monitor reads: whether cloudflared runs and says it is connected (its own local `/ready`, no call to
	 * Cloudflare). Null when no tunnel is set up on this host, so the monitor shows the check as not applicable.
	 */
	async tunnelReadiness(): Promise<{
		active: boolean;
		ready: boolean;
	} | null> {
		if (!this.settings().tunnel || !this.o.process) return null;
		const { active, ready } = await this.o.process.status();
		return { active, ready };
	}

	/** Whether cloudflared should run now; null when there is a tunnel and its token is missing here. */
	tunnelWanted(): boolean | null {
		if (!this.settings().tunnel) return false;
		return this.o.process?.hasToken() ? true : null;
	}

	/** The tail of cloudflared's log ("View logs"). */
	async logs(lines: number): Promise<string[]> {
		if (!this.o.process)
			throw new NeoError(
				"UNAVAILABLE",
				"The tunnel is not managed on this host",
			);
		return this.o.process.logs(lines);
	}

	/**
	 * The names the ingress list carries: every enabled row whose DNS record is (or is about to be) neo's. A name that
	 * should be behind Cloudflare Access but has no application of its own is never routed (fail closed): it would be
	 * open to everyone.
	 */
	private ingressHostnames(): string[] {
		return this.o.db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.enabled, true))
			.all()
			.filter(
				(r) =>
					// a machine name is routed only where machines are wired in (the feature is on)
					(r.kind !== "machine" || this.o.machines !== undefined) &&
					// the machine is gone: nothing is served, and the reconcile does not put the entry back
					!this.machineGone(r) &&
					(r.dnsState === "ok" || r.dnsState === "pending") &&
					!((r.access as AccessPolicy).mode === "access" && !r.accessAppId),
			)
			.map((r) => r.hostname);
	}

	private async putIngressFromRows(
		td: tunnel.TunnelDeps,
		tunnelId: string,
	): Promise<void> {
		const hash = await tunnel.putIngress(
			td,
			tunnelId,
			this.ingressHostnames(),
			this.o.caddyPort,
		);
		this.patch({ ingressHash: hash });
	}

	private async syncIngress(
		d: ReturnType<CloudflareService["deps"]>,
	): Promise<void> {
		const t = this.settings().tunnel;
		if (!t) return;
		await this.putIngressFromRows(d.tunnel, t.id);
		await this.o.refreshTunnel();
	}

	// ---- Access defaults ----

	async accessDefaults(input: AccessDefaultsInput): Promise<CloudflareStatus> {
		const { s, client } = await this.writable(["access_org_read"]);
		const d = this.deps(s, client);
		try {
			const org = await access.organization(d.access);
			if (org.authDomain !== `${input.teamDomain}.cloudflareaccess.com`)
				throw new NeoError(
					"INVALID",
					`Your Zero Trust team is ${org.authDomain}, not ${input.teamDomain}.cloudflareaccess.com`,
				);
			this.patch({
				teamDomain: org.authDomain,
				sessionDuration: input.sessionDuration,
				defaultEmails: input.defaultEmails,
			});
			// The login methods the account offers, remembered for display (the default list is chosen separately).
			await this.refreshIdps(d);
		} catch (error) {
			return fail(error);
		}
		this.verifiers.clear();
		this.o.audit("cloudflare.access.defaults");
		return this.status();
	}

	// ---- login methods (identity providers) ----

	/** Asks Cloudflare which identity providers exist now and remembers the answer (a display cache, never an authorization). */
	private async refreshIdps(
		d: ReturnType<CloudflareService["deps"]>,
	): Promise<IdentityProvider[]> {
		const live = await access.listIdentityProviders(d.access);
		const idps = this.settings().idps;
		this.patch({
			idps: { ...idps, known: live, checkedAt: this.o.clock() },
		});
		return live;
	}

	/**
	 * The login methods one application gets: its own selection, else the default list, checked against the providers that
	 * exist right now (asked again here; the cached list never authorizes). Fails closed: nothing chosen or a vanished
	 * provider is an error, never "every provider".
	 */
	private async idpIdsFor(
		d: ReturnType<CloudflareService["deps"]>,
		policy: AccessPolicy,
		live?: IdentityProvider[],
	): Promise<string[]> {
		const before = this.settings().idps;
		const list = live ?? (await this.refreshIdps(d));
		return access.effectiveIdpIds({
			live: list,
			selected: policy.mode === "access" ? policy.idpIds : undefined,
			defaults: before.defaultIds,
			known: before.known,
		});
	}

	/** `Name (id)` for the audit trail: names from the list just fetched. */
	private idpLabels(ids: readonly string[]): string {
		const known = this.settings().idps.known ?? [];
		return ids
			.map((id) => {
				const p = known.find((k) => k.id === id);
				return p ? `${p.name} (${id})` : id;
			})
			.join(", ");
	}

	/** The default list as the cache sees it (for display and the gate); a write never relies on it. */
	private cachedDefault(s: CloudflareSettings): string[] {
		return (
			s.idps.defaultIds ??
			(s.idps.known ? access.legacyDefault(s.idps.known) : null) ??
			[]
		);
	}

	/** An application that was created again has a new id and audience: the row and, for the panel, the gate's audience follow. */
	private adoptApp(row: HostRow, app: access.EnsureApp): void {
		if (app.id === row.accessAppId) return;
		this.setRow(row.id, { accessAppId: app.id });
		if (row.kind === "panel") {
			this.panelAud = app.aud;
			this.o.secrets.put("cloudflare/panel-aud", app.aud);
		}
	}

	private lastKnownAttempt = Number.NEGATIVE_INFINITY;

	/**
	 * Fills the cache once when it is empty (an install from before login methods existed); a failure leaves it empty and is
	 * not tried again for a minute (status is polled).
	 */
	private async ensureKnown(): Promise<void> {
		const s = this.settings();
		if (s.idps.known !== null || !this.hasToken || !s.account || !s.zone)
			return;
		const h = s.health;
		if (!h?.valid || h.missing.includes("access_org_read")) return;
		if (this.o.clock() - this.lastKnownAttempt < 60_000) return;
		this.lastKnownAttempt = this.o.clock();
		try {
			await this.refreshIdps(this.deps(s, this.client()));
		} catch {
			// the page shows "not checked"; status must not fail because Cloudflare is slow
		}
	}

	/** The account's identity providers, fresh from Cloudflare (Settings > Cloudflare > Login methods). */
	async identityProviders(): Promise<IdentityProviderList> {
		const { s, client } = await this.writable(["access_org_read"]);
		try {
			const providers = await this.refreshIdps(this.deps(s, client));
			return { providers, checkedAt: this.o.clock() };
		} catch (error) {
			return fail(error);
		}
	}

	/**
	 * Saves the default login methods (checked against the live list) and brings the Access applications of the names that
	 * follow the default to it. A name that cannot be updated is reported; the others are still updated.
	 */
	async setDefaultIdps(idpIds: string[]): Promise<SetDefaultIdpsResult> {
		return this.serial(async () => {
			const { s, client } = await this.writable([
				"access_org_read",
				"access_apps_edit",
			]);
			const d = this.deps(s, client);
			const ids = [...new Set(idpIds)];
			const failed: SetDefaultIdpsResult["failed"] = [];
			try {
				const live = await this.refreshIdps(d);
				const gone = ids.filter((id) => !live.some((p) => p.id === id));
				if (gone.length > 0)
					throw new NeoError(
						"INVALID",
						`Cloudflare Zero Trust has no login method with the id ${gone.join(", ")}. Refresh the list and choose again.`,
					);
				this.patch({ idps: { ...this.settings().idps, defaultIds: ids } });
				this.o.audit("cloudflare.access.idps.default", this.idpLabels(ids));
				for (const row of this.rows()) {
					const policy = row.access as AccessPolicy;
					if (policy.mode !== "access" || policy.idpIds || !row.accessAppId)
						continue;
					try {
						const app = await access.ensureApp(d.access, row.hostname, policy, {
							sessionDuration: s.sessionDuration,
							idpIds: ids,
							existingId: row.accessAppId,
						});
						this.adoptApp(row, app);
						this.o.audit(
							"cloudflare.access.idps",
							`${row.hostname}: ${this.idpLabels(ids)}`,
						);
					} catch (error) {
						failed.push({ hostname: row.hostname, message: messageOf(error) });
						this.o.onError(error);
					}
				}
			} catch (error) {
				return fail(error);
			}
			return { status: await this.status(), failed };
		});
	}

	/** Made at its first use: a field's initializer may run before the options are set. */
	private audienceCache: ReturnType<typeof createAccessAudiences> | undefined;

	private get audiences() {
		this.audienceCache ??= createAccessAudiences({
			db: this.o.db,
			clock: () => this.o.clock(),
			read: (appId) =>
				access.appAud(this.deps(this.settings(), this.client()).access, appId),
			onError: (error) => this.o.onError(error),
		});
		return this.audienceCache;
	}

	/**
	 * What a pass of Cloudflare for this public name is checked against: the audience of its own Access application and
	 * the team's keys. Null without a team or an application, and while the audience cannot be read. The token is needed
	 * to read it once; what was read is kept.
	 */
	async accessFor(
		hostnameId: string,
	): Promise<{ aud: string; verifier: JwtVerifier } | null> {
		const row = this.o.db
			.select({ accessAppId: publicHostname.accessAppId })
			.from(publicHostname)
			.where(eq(publicHostname.id, hostnameId))
			.get();
		if (!row?.accessAppId) return null;
		const verifier = this.verifier();
		if (!verifier) return null;
		const aud = await this.audiences(hostnameId, row.accessAppId);
		return aud ? { aud, verifier } : null;
	}

	/**
	 * The public names neod is asked about and cannot check, by row id: it refuses their visitors. A read that failed is
	 * tried again here on its own rhythm, so that the notice goes once the application can be read.
	 */
	unreadableNames(): string[] {
		const team = this.verifier() !== null;
		const failing = new Set(this.audiences.failing());
		return this.rows()
			.filter((row) => {
				// (the names the tunnel serves, of those neod is asked about)
				if (!row.enabled || row.dnsState === "conflict") return false;
				if (row.kind !== "stack" && row.kind !== "machine") return false;
				if (AccessPolicy.safeParse(row.access).data?.mode !== "access")
					return false;
				if (!team || !row.accessAppId) return true;
				if (this.audiences.kept(row.id, row.accessAppId)) return false;
				if (!this.hasToken) return true;
				if (!failing.has(row.id)) return false;
				void this.audiences(row.id, row.accessAppId);
				return true;
			})
			.map((row) => row.id);
	}

	private verifier(): JwtVerifier | null {
		const team = this.settings().teamDomain;
		if (!team) return null;
		let v = this.verifiers.get(team);
		if (!v) {
			v =
				this.o.verifierFor?.(team) ??
				createJwtVerifier({ teamDomain: team, certsUrl: this.o.certsUrl });
			this.verifiers.set(team, v);
		}
		return v;
	}

	// ---- public hostnames of stacks ----

	private rows(): HostRow[] {
		return this.o.db.select().from(publicHostname).all();
	}

	private row(id: string): HostRow {
		const row = this.o.db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.id, id))
			.get();
		if (!row) throw new NeoError("NOT_FOUND", "No such public name");
		return row;
	}

	private setRow(id: string, change: Partial<HostRow>): void {
		this.o.db
			.update(publicHostname)
			.set(change)
			.where(eq(publicHostname.id, id))
			.run();
	}

	hostnamesOf(stackId: string): HostRow[] {
		return this.o.db
			.select()
			.from(publicHostname)
			.where(eq(publicHostname.stackId, stackId))
			.all();
	}

	/** The stack a stack name belongs to (for the router, which answers with that stack's exposure). */
	stackNameOfHostname(id: string): string {
		const row = this.row(id);
		const stack =
			row.kind === "stack" && row.stackId
				? this.o.stacks.byId(row.stackId)
				: null;
		if (!stack)
			throw new NeoError("NOT_FOUND", "That name does not belong to a stack");
		return stack.name;
	}

	hostnamesOfMachine(machineId: string): HostRow[] {
		return this.o.db
			.select()
			.from(publicHostname)
			.where(
				and(
					eq(publicHostname.kind, "machine"),
					eq(publicHostname.machineId, machineId),
				),
			)
			.all();
	}

	/** The machine a machine name belongs to (for the router, which answers with that machine's names). */
	machineNameOfHostname(id: string): string {
		const row = this.row(id);
		const machine =
			row.kind === "machine" && row.machineId
				? this.o.machines?.byId(row.machineId)
				: undefined;
		if (!machine)
			throw new NeoError("NOT_FOUND", "That name does not belong to a machine");
		return machine.name;
	}

	/**
	 * A machine name whose machine neo does not know, and the machine list has been read at least once (before that, an
	 * empty list says nothing about the machines). Such a name is not served, is listed only as an orphan, can be removed by
	 * the owner, and is not brought back in Cloudflare by the reconcile.
	 */
	private machineGone(row: Pick<HostRow, "kind" | "machineId">): boolean {
		const machines = this.o.machines;
		return (
			row.kind === "machine" &&
			row.machineId !== null &&
			machines !== undefined &&
			machines.loaded() &&
			!machines.byId(row.machineId)
		);
	}

	list(): PublicHostname[] {
		return this.rows().flatMap((r) => {
			if (r.kind === "machine" && r.machineId) {
				const machine = this.o.machines?.byId(r.machineId);
				if (machine)
					return [this.shown(r, { stack: null, machine: machine.name })];
				return this.machineGone(r)
					? [this.shown(r, { stack: null, machine: null, orphan: true })]
					: [];
			}
			if (r.kind !== "stack" || !r.stackId) return [];
			const stack = this.o.stacks.byId(r.stackId);
			return stack ? [this.shown(r, { stack: stack.name, machine: null })] : [];
		});
	}

	/**
	 * Add a public name for a machine. The name has a target of its own (port, scheme, certificate check) on the address the
	 * machine reports now, pinned in the row after the same checks as a web address (running, an address, the machine's own
	 * address with the owner's acknowledgement, private, outside the Docker networks, the gateway's policies). No web address
	 * is needed. The access policy is the caller's (the panel defaults to Cloudflare Access; public is an explicit choice).
	 */
	async addMachineHostname(
		machineName: string,
		spec: Pick<HostnameSpec, "label" | "zone" | "access"> & {
			target: MachineTarget;
			acknowledgeInfrastructure?: boolean;
		},
		opening: OpeningStep = {},
	): Promise<PublicHostname> {
		const machine = this.o.machines?.byName(machineName);
		if (!machine)
			throw new NeoError(
				"NOT_FOUND",
				`The machine ${machineName} does not exist`,
			);
		const names = this.requireNames();
		if (spec.zone !== names.base)
			throw new NeoError(
				"INVALID",
				`Public names live directly under ${names.base}`,
			);
		// Marked before the queue (synchronously, in the same turn as the checks above): a removal that finds no rows yet still
		// has to wait for this add, which may create its row any moment.
		this.addsInFlight.set(
			machine.id,
			(this.addsInFlight.get(machine.id) ?? 0) + 1,
		);
		try {
			// The machine is checked again inside the queue: a removal that was queued first has finished by then (its cleanup
			// read the rows before this one adds its own), and one that comes later cleans up after this add.
			return await this.serial(async () => {
				const machines = this.o.machines;
				if (!machines?.byId(machine.id))
					throw new NeoError(
						"NOT_FOUND",
						`The machine ${machineName} does not exist`,
					);
				const pinned = await machines.assertUpstream(
					machine.id,
					spec.target.port,
					spec.target.scheme,
					spec.acknowledgeInfrastructure === true,
				);
				const view = await this.addRow({
					allow: opening.allow,
					kind: "machine",
					stackId: null,
					machineId: machine.id,
					label: spec.label,
					service: null,
					port: spec.target.port,
					machineHost: pinned.host,
					machineScheme: spec.target.scheme,
					machineTlsInsecure: spec.target.tlsInsecure,
					policy: spec.access,
					stackName: null,
				});
				this.auditAcknowledged(view.hostname, pinned.overridden);
				return view;
			});
		} finally {
			const left = (this.addsInFlight.get(machine.id) ?? 1) - 1;
			if (left > 0) this.addsInFlight.set(machine.id, left);
			else this.addsInFlight.delete(machine.id);
		}
	}

	/** The owner's acknowledgement that let the router / a nameserver address through is audited per save. */
	private auditAcknowledged(hostname: string, overridden: string | null): void {
		if (overridden)
			this.o.audit(
				"cloudflare.hostname.acknowledged-infrastructure",
				`${hostname}: ${overridden}`,
			);
	}

	/** The tunnel server follows the rows; a failure to hand it over is reported, never thrown (a cleanup must finish). */
	private async refreshTunnelQuietly(): Promise<void> {
		try {
			await this.o.refreshTunnel();
		} catch (error) {
			this.o.onError(error);
		}
	}

	/**
	 * A machine is gone: its public names go, in Cloudflare too. Nothing here throws: the
	 * machine and the web address are removed anyway. A name that could not be removed stays, DISABLED (so it is not served,
	 * and a web address saved later does not bring it back), and the failure is audited. The rows are read inside the
	 * queue, so a name that is being added right now is seen too.
	 */
	async removeMachineHostnames(machineId: string): Promise<void> {
		// Nothing to clean up and no add that could create something: do not wait behind a Cloudflare request that may be
		// slow or timing out (the web address removal and the machine deletion wait for this).
		if (
			this.hostnamesOfMachine(machineId).length === 0 &&
			!this.addsInFlight.has(machineId)
		)
			return;
		await this.serial(async () => {
			const rows = this.hostnamesOfMachine(machineId);
			if (rows.length === 0) return;
			if (!this.hasToken || !this.settings().tunnel) {
				// Nothing was ever created in Cloudflare without a token; drop the rows.
				for (const r of rows)
					this.o.db
						.delete(publicHostname)
						.where(eq(publicHostname.id, r.id))
						.run();
				await this.refreshTunnelQuietly();
				return;
			}
			try {
				const { s, client } = await this.writable(["tunnel_edit", "dns_edit"]);
				const d = this.deps(s, client);
				for (const row of rows) {
					try {
						await this.dropRow(d, row);
						this.o.audit("cloudflare.hostname.remove machine", row.hostname);
					} catch (error) {
						this.o.audit("cloudflare.hostname.cleanup-failed", row.hostname);
						this.o.onError(error);
					}
				}
			} catch (error) {
				// no write access to Cloudflare at all (the token changed): the names are switched off locally, which needs
				// no Cloudflare access, so they stay unserved until the owner removes them
				for (const row of this.hostnamesOfMachine(machineId)) {
					this.setRow(row.id, { enabled: false });
					this.o.audit("cloudflare.hostname.cleanup-failed", row.hostname);
				}
				this.o.onError(error);
			}
			await this.refreshTunnelQuietly();
		});
	}

	/**
	 * Names of machines that no longer exist are removed again: the cleanup that ran when the machine went could not reach
	 * Cloudflare. Inside the queue, with write access.
	 */
	private async dropOrphanMachineRows(
		d: ReturnType<CloudflareService["deps"]>,
	): Promise<void> {
		const machines = this.o.machines;
		if (!machines) return;
		// An empty machine list at boot (libvirt not reachable yet) says nothing about the machines: the sweep is destructive
		// (DNS record, Access application with the owner's policy) and cannot be undone, so it waits for the first real list.
		if (!machines.loaded()) {
			// said once per episode, and only when there is a machine name that could have been swept
			if (
				!this.sweepSkipLogged &&
				this.rows().some((r) => r.kind === "machine")
			) {
				this.sweepSkipLogged = true;
				this.o.audit("cloudflare.orphan-sweep.skipped machines not loaded yet");
			}
			return;
		}
		this.sweepSkipLogged = false;
		const machineRows = this.rows().filter(
			(r) => r.kind === "machine" && r.machineId,
		);
		// a suspect whose row is gone is forgotten
		for (const id of this.orphanSuspects)
			if (!machineRows.some((r) => r.id === id)) this.orphanSuspects.delete(id);
		for (const id of this.orphanKeptSaid)
			if (!machineRows.some((r) => r.id === id)) this.orphanKeptSaid.delete(id);
		for (const row of machineRows) {
			if (row.machineId && machines.byId(row.machineId)) {
				// seen alive again: the earlier sighting does not count
				this.orphanSuspects.delete(row.id);
				this.orphanKeptSaid.delete(row.id);
				continue;
			}
			// A name goes only when two reconcile passes in a row saw its machine missing: one pass can be a list that left a
			// machine out (a domain the API cannot show) or a poll that was half done.
			if (!this.orphanSuspects.has(row.id)) {
				this.orphanSuspects.add(row.id);
				continue;
			}
			// Only a switched-off name is swept (a failed cleanup switches it off first; a name the owner switched off by hand
			// looks the same). An enabled name whose machine merely looks missing is never deleted: that can be neo's own error
			// (a mapping that rejects existing domains after an upgrade, the wrong libvirt URI), and the delete cannot be
			// undone. It is not served either way (the machine is not running), so it fails closed, and the owner can remove it
			// (Settings > Cloudflare) when its machine is really gone. Said from the second sighting on, once per name per run.
			if (row.enabled) {
				if (!this.orphanKeptSaid.has(row.id)) {
					this.orphanKeptSaid.add(row.id);
					this.o.audit(
						"cloudflare.orphan-sweep.kept machine not found, not removed",
						row.hostname,
					);
				}
				continue;
			}
			try {
				await this.dropRow(d, row);
				this.orphanSuspects.delete(row.id);
				this.o.audit("cloudflare.hostname.remove machine orphan", row.hostname);
			} catch (error) {
				// stays a suspect: the next pass tries again at once
				this.o.onError(error);
			}
		}
	}

	/** What `addHostname` would refuse for this label: a reserved name, or one that is taken. Changes nothing. */
	async assertNameFree(label: string): Promise<void> {
		const hostname = this.guard().assertPublicName(
			`${label}.${this.requireNames().base}`,
		);
		if (this.rows().some((r) => r.hostname === hostname))
			throw new NeoError("CONFLICT", `${hostname} is already in use`);
		await assertNotTheMethodsName(this.o.db, hostname, (run) =>
			this.readAccess(["access_org_read"], run),
		);
	}

	/**
	 * Add a public name for a stack's service. Order: the Access application first (a name is never public for a moment it
	 * should not be), then the CNAME, then the ingress and Caddy's route, then the read-back. A step that fails undoes the
	 * earlier ones and the Cloudflare sentence is the error.
	 */
	async addHostname(
		stackName: string,
		spec: HostnameSpec,
		opening: OpeningStep = {},
	): Promise<PublicHostname> {
		const stack = this.o.stacks.byName(stackName);
		if (!stack) throw new NeoError("NOT_FOUND", `No stack named ${stackName}`);
		const names = this.requireNames();
		if (spec.zone !== names.base)
			throw new NeoError(
				"INVALID",
				`Public names live directly under ${names.base}`,
			);
		if (this.o.services) {
			const have = await this.o.services(stackName);
			if (!have.includes(spec.service))
				throw new NeoError(
					"INVALID",
					`The stack has no service named ${spec.service}`,
				);
		}
		return this.serial(() =>
			this.addRow({
				kind: "stack",
				stackId: stack.id,
				label: spec.label,
				service: spec.service,
				port: spec.port,
				policy: spec.access,
				stackName,
				allow: opening.allow,
			}),
		);
	}

	private writeAppPublic(
		hostnameId: string,
		values: Partial<typeof appPublic.$inferInsert>,
	): void {
		this.o.db
			.insert(appPublic)
			.values({ hostnameId, ...values })
			.onConflictDoUpdate({ target: appPublic.hostnameId, set: values })
			.run();
	}

	/** The row as a view, with whether its app is told who signed in. */
	private shown(
		row: HostRow,
		extra: Parameters<typeof rowView>[1],
	): PublicHostname {
		const told = toldFields(this.o.db, row);
		const clientId = told.tellApp
			? publicAudience(this.o.db, this.o.gateway?.routes?.() ?? [], {
					...stateOfRow(this.o.db, row),
					id: row.id,
				})
			: null;
		return {
			...rowView(row, extra),
			...told,
			...(clientId ? { clientId } : {}),
		};
	}

	/** What may stand beside what (`app-login/public-rules.ts`), before anything is written. */
	private checkPublic(
		after: PublicState,
		before: PublicState | null,
		allow: AllowOpening | undefined,
	): void {
		assertPublicNameAllowed(
			this.o.db,
			this.o.gateway?.routes?.() ?? [],
			after,
			before,
			allow,
		);
	}

	private async addRow(a: {
		kind: "stack" | "machine" | "panel" | "hooks" | "drop" | "signin";
		stackId: string | null;
		/** The UUID of the machine (kind `machine`). */
		machineId?: string;
		label: string;
		service: string | null;
		port: number | null;
		/** The pinned target of a machine's name (kind `machine`). */
		machineHost?: string;
		machineScheme?: "http" | "https";
		machineTlsInsecure?: boolean;
		policy: AccessPolicy;
		stackName: string | null;
		allow?: AllowOpening | undefined;
	}): Promise<PublicHostname> {
		const needs: RequiredScope[] = ["tunnel_edit", "zone_read", "dns_edit"];
		if (a.policy.mode === "access")
			needs.push("access_apps_edit", "access_org_read");
		const { s, client } = await this.writable(needs);
		if (!s.tunnel)
			throw new NeoError("UNAVAILABLE", "Create the Cloudflare tunnel first");
		const d = this.deps(s, client);
		const hostname = d.guard.assertPublicName(
			`${a.label}.${this.requireNames().base}`,
		);
		// the sign-in itself may come back to it: it is what the method was made for
		if (a.kind !== "signin")
			await assertNotTheMethodsName(this.o.db, hostname, (run) =>
				run(d.access),
			);
		if (a.policy.mode === "access" && !s.teamDomain)
			throw new NeoError(
				"FORBIDDEN",
				"Set up Cloudflare Access (the team and the login methods) before a name needs it",
			);
		if (a.kind === "stack" || a.kind === "machine")
			this.checkPublic(
				{
					id: null,
					kind: a.kind,
					stackId: a.stackId,
					machineId: a.machineId ?? null,
					service: a.service,
					port: a.port,
					host: a.machineHost ?? null,
					hostname,
					mode: a.policy.mode,
					enabled: true,
					tellApp: false,
				},
				null,
				a.allow,
			);
		const id = randomUUID();
		const comment = dns.ownerComment(a.kind, id);
		try {
			this.o.db
				.insert(publicHostname)
				.values({
					id,
					stackId: a.stackId,
					machineId: a.machineId ?? null,
					kind: a.kind,
					hostname,
					zone: this.requireNames().base,
					service: a.service,
					port: a.port,
					machineHost: a.machineHost ?? null,
					machineScheme: a.machineScheme ?? null,
					machineTlsInsecure: a.machineTlsInsecure ?? null,
					access: a.policy,
					enabled: true,
					dnsRecordId: null,
					accessAppId: null,
					dnsState: "pending",
					lastCheck: null,
					createdAt: this.o.clock(),
				})
				.run();
		} catch {
			throw new NeoError("CONFLICT", `${hostname} is already in use`);
		}
		let appId: string | null = null;
		let recordId: string | null = null;
		const undo = async (): Promise<void> => {
			this.setRow(id, { enabled: false });
			try {
				if (recordId) await dns.removeRecord(d.dns, hostname, recordId);
			} catch (error) {
				this.o.onError(error);
			}
			try {
				if (appId) await access.removeApp(d.access, appId);
			} catch (error) {
				this.o.onError(error);
			}
			this.o.db.delete(publicHostname).where(eq(publicHostname.id, id)).run();
			try {
				await this.syncIngress(d);
			} catch (error) {
				this.o.onError(error);
			}
		};
		try {
			// A foreign record is found before anything is created: the name stays unrouted and the owner decides.
			const state = await dns.dnsState(d.dns, hostname, s.tunnel.id);
			if (state === "conflict") {
				this.setRow(id, { dnsState: "conflict" });
				this.o.audit("cloudflare.hostname.conflict", hostname);
				return this.viewOf(id);
			}
			if (a.policy.mode === "access") {
				const idpIds = await this.idpIdsFor(d, a.policy);
				const app = await access.ensureApp(d.access, hostname, a.policy, {
					sessionDuration: s.sessionDuration,
					idpIds,
				});
				appId = app.id;
				this.o.audit(
					"cloudflare.access.idps",
					`${hostname}: ${this.idpLabels(idpIds)}`,
				);
				this.setRow(id, { accessAppId: appId });
			}
			const cname = await dns.ensureCname(
				d.dns,
				hostname,
				s.tunnel.id,
				comment,
			);
			if (cname.state === "conflict") {
				// Raced with somebody who created the record meanwhile.
				await undoApp(d, appId);
				appId = null;
				this.setRow(id, { dnsState: "conflict", accessAppId: null });
				return this.viewOf(id);
			}
			recordId = cname.id;
			this.setRow(id, { dnsRecordId: recordId });
			await this.syncIngress(d);
			const back = await dns.dnsState(d.dns, hostname, s.tunnel.id);
			if (back !== "ok")
				throw new NeoError("UNAVAILABLE", "The DNS record did not read back");
			this.setRow(id, { dnsState: "ok" });
			await this.o.refreshTunnel();
		} catch (error) {
			await undo();
			return fail(error);
		}
		this.o.audit(`cloudflare.hostname.add ${a.kind}`, hostname);
		return this.viewOf(id);
	}

	private viewOf(id: string): PublicHostname {
		const row = this.row(id);
		if (row.kind === "machine")
			return this.shown(row, {
				stack: null,
				// a machine that is gone while its name is being removed has no name any more
				machine:
					(row.machineId ? this.o.machines?.byId(row.machineId)?.name : null) ??
					"unknown",
			});
		const stack = row.stackId ? this.o.stacks.byId(row.stackId) : null;
		return this.shown(row, {
			stack: stack?.name ?? row.kind,
			machine: null,
		});
	}

	async updateHostname(
		input: HostnameUpdateInput,
		opening: OpeningStep = {},
	): Promise<PublicHostname> {
		return this.serial(async () => {
			const row = this.row(input.id);
			if (row.kind !== "stack" && row.kind !== "machine")
				throw new NeoError(
					"INVALID",
					"Only the names of a stack or a machine are edited here",
				);
			// A machine's name has a target (port, scheme, pinned address), not a service; a stack's name has no such target.
			if (
				row.kind === "machine" &&
				(input.service !== undefined || input.port !== undefined)
			)
				throw new NeoError(
					"INVALID",
					"A machine's name points at a port of the machine; change its target",
				);
			if (row.kind === "stack" && input.target !== undefined)
				throw new NeoError("INVALID", "Only a machine's name has a target");
			const before = stateOfRow(this.o.db, row);
			const after: PublicState = {
				...before,
				service: input.service ?? row.service,
				port: input.port ?? input.target?.port ?? row.port,
				mode: input.access?.mode ?? before.mode,
				enabled: input.enabled ?? row.enabled,
				tellApp: input.tellApp ?? before.tellApp,
			};
			// looked at twice (below); the password step counts once. It says more people at Access with what else opens.
			const more = morePeople(row.hostname, row.access, input.access);
			const step = opening.allow;
			const allow = askedOnce(
				step &&
					((o: Opening) => step(more && o !== more ? together([o, more]) : o)),
			);
			// before anything is asked: no password makes a guest the app's owner
			assertNoGuestLeftNamelessByName(
				this.o.db,
				this.o.gateway?.routes?.() ?? [],
				before,
				after,
			);
			this.checkPublic(after, before, allow);
			assertOpeningAllowed(more, allow);
			const tell =
				input.tellApp === undefined
					? null
					: planTellApp(
							this.o.db,
							after,
							input.tellApp,
							input.confirmNoOtherWay === true,
						);
			// a name pointed at another service or port: its passes are for another app from now on
			const renewed = renewedAudience(this.o.db, before, after);
			const audienceBefore = publicName(this.o.db, row.id).passAudience;
			const needs: RequiredScope[] = ["tunnel_edit"];
			if (input.access) needs.push("access_apps_edit", "access_org_read");
			const { s, client } = await this.writable(needs);
			const d = this.deps(s, client);
			// Saving the target again pins the machine's CURRENT address, after the checks of a new name (the same shared check
			// as the add, acknowledgement included); nothing is written when they refuse. Without `target` the pinned address
			// stays, whatever the machine reports now. The new target is written only after the Cloudflare steps that can
			// fail (so a tunnel refresh from any machine event meanwhile never serves it) and is put back if the hand-over
			// to the tunnel fails: a failed save never leaves a new address in the row.
			let acknowledged: string | null = null;
			let target: Partial<HostRow> | null = null;
			if (row.kind === "machine" && input.target !== undefined) {
				const machines = this.o.machines;
				if (!machines || !row.machineId || !machines.byId(row.machineId))
					throw new NeoError("NOT_FOUND", "That machine does not exist");
				const pinned = await machines.assertUpstream(
					row.machineId,
					input.target.port,
					input.target.scheme,
					input.acknowledgeInfrastructure === true,
				);
				acknowledged = pinned.overridden;
				target = {
					port: input.target.port,
					machineHost: pinned.host,
					machineScheme: input.target.scheme,
					machineTlsInsecure: input.target.tlsInsecure,
				};
			}
			const previousTarget = {
				port: row.port,
				machineHost: row.machineHost,
				machineScheme: row.machineScheme,
				machineTlsInsecure: row.machineTlsInsecure,
			};
			if (input.service !== undefined && this.o.services) {
				const stack = row.stackId ? this.o.stacks.byId(row.stackId) : null;
				const have = stack ? await this.o.services(stack.name).catch(fail) : [];
				if (!have.includes(input.service))
					throw new NeoError(
						"INVALID",
						`The stack has no service named ${input.service}`,
					);
			}
			// the machine's address of now, where the save pins it
			if (target?.machineHost)
				assertNoGuestLeftNamelessByName(
					this.o.db,
					this.o.gateway?.routes?.() ?? [],
					before,
					{ ...after, host: target.machineHost },
				);
			// Once more, with no wait left before the first write: the sign-in may have been switched on since.
			this.checkPublic(
				target?.machineHost ? { ...after, host: target.machineHost } : after,
				before,
				allow,
			);
			try {
				if (input.service !== undefined || input.port !== undefined) {
					this.o.db.transaction(() => {
						this.setRow(row.id, {
							service: input.service ?? row.service,
							port: input.port ?? row.port,
						});
						if (renewed) this.writeAppPublic(row.id, { passAudience: renewed });
					});
				}
				if (input.access) await this.changeAccess(d, s, row, input.access);
				if (target) {
					const pointed = target;
					this.o.db.transaction(() => {
						this.setRow(row.id, pointed);
						if (renewed) this.writeAppPublic(row.id, { passAudience: renewed });
					});
				}
				try {
					if (input.enabled !== undefined && input.enabled !== row.enabled) {
						this.setRow(row.id, { enabled: input.enabled });
						await this.syncIngress(d);
					} else {
						await this.o.refreshTunnel();
					}
				} catch (error) {
					if (target) {
						// the tunnel did not take the new target: the row says what is served again
						this.setRow(row.id, previousTarget);
						if (renewed)
							this.writeAppPublic(row.id, { passAudience: audienceBefore });
						await this.refreshTunnelQuietly();
					}
					throw error;
				}
			} catch (error) {
				return fail(error);
			}
			if (tell) {
				this.writeAppPublic(row.id, {
					...tell,
					...(renewed ? { passAudience: renewed } : {}),
				});
				// the name's route says which id it was built for, and this may have given it its first one
				await this.o.reapply?.();
				if (tell.tellApp !== before.tellApp)
					this.o.audit(
						`app-login.public.changed ${tell.tellApp ? "on" : "off"}`,
						row.id,
					);
			}
			if (target)
				this.o.audit(
					"cloudflare.hostname.target",
					`${row.hostname}: ${target.machineScheme}://${target.machineHost}:${target.port}`,
				);
			this.o.audit(
				input.enabled === undefined
					? "cloudflare.hostname.update"
					: input.enabled
						? "cloudflare.hostname.enable"
						: "cloudflare.hostname.disable",
				row.hostname,
			);
			this.auditAcknowledged(row.hostname, acknowledged);
			return this.viewOf(row.id);
		});
	}

	private async changeAccess(
		d: ReturnType<CloudflareService["deps"]>,
		s: CloudflareSettings,
		row: HostRow,
		policy: AccessPolicy,
	): Promise<void> {
		if (policy.mode === "access") {
			if (!s.teamDomain)
				throw new NeoError("FORBIDDEN", "Set up Cloudflare Access first");
			const idpIds = await this.idpIdsFor(d, policy);
			const app = await access.ensureApp(d.access, row.hostname, policy, {
				sessionDuration: s.sessionDuration,
				idpIds,
				existingId: row.accessAppId,
			});
			this.setRow(row.id, { access: policy, accessAppId: app.id });
			this.o.audit(
				"cloudflare.access.idps",
				`${row.hostname}: ${this.idpLabels(idpIds)}`,
			);
			return;
		}
		// Public: the owner chose to drop the login; the application goes after the row says so.
		this.setRow(row.id, { access: policy, accessAppId: null });
		if (row.accessAppId) await access.removeApp(d.access, row.accessAppId);
	}

	async removeHostname(id: string, opening: OpeningStep = {}): Promise<void> {
		await this.removeRow(id, (row) => {
			if (row.kind === "stack" || row.kind === "machine")
				assertPublicNameRemovable(
					this.o.db,
					stateOfRow(this.o.db, row),
					opening.allow,
				);
		});
	}

	/** The one removal path. `check` runs inside the queue, on the row as it is then, before anything is changed. */
	private async removeRow(
		id: string,
		check?: (row: HostRow) => void,
	): Promise<HostRow> {
		return this.serial(async () => {
			const row = this.row(id);
			check?.(row);
			const { s, client } = await this.writable(["tunnel_edit", "dns_edit"]);
			const d = this.deps(s, client);
			await this.dropRow(d, row);
			this.o.audit("cloudflare.hostname.remove", row.hostname);
			return row;
		});
	}

	/**
	 * The owner removes the public name of a machine neo does not know (listed as an orphan): the machine was deleted outside
	 * neo, or a cleanup never ran. Only that kind of row, and only once the machine list was read (checked again inside the
	 * queue); the removal is the one of `removeHostname`. Returns the hostname, for the caller's audit line.
	 */
	async removeOrphan(id: string): Promise<string> {
		const row = await this.removeRow(id, (r) => {
			if (!this.machineGone(r))
				throw new NeoError(
					"INVALID",
					"Only the name of a machine that is not found can be removed here",
				);
		});
		return row.hostname;
	}

	/** Route first (nothing reaches the name), then the record (only if neo's), then the application, then the row. */
	private async dropRow(
		d: ReturnType<CloudflareService["deps"]>,
		row: HostRow,
	): Promise<void> {
		try {
			this.setRow(row.id, { enabled: false });
			await this.syncIngress(d);
			if (row.dnsRecordId)
				await dns.removeRecord(d.dns, row.hostname, row.dnsRecordId);
			if (row.accessAppId) await access.removeApp(d.access, row.accessAppId);
			this.o.db
				.delete(publicHostname)
				.where(eq(publicHostname.id, row.id))
				.run();
			await this.o.refreshTunnel();
		} catch (error) {
			return fail(error);
		}
	}

	/** The owner confirmed taking over a foreign record: it now points at the tunnel and carries neo's tag. */
	async takeOver(id: string): Promise<PublicHostname> {
		return this.serial(async () => {
			const row = this.row(id);
			if (row.dnsState !== "conflict")
				throw new NeoError("INVALID", "That name has no conflict");
			const needs: RequiredScope[] = ["dns_edit", "tunnel_edit"];
			if ((row.access as AccessPolicy).mode === "access" && !row.accessAppId)
				needs.push("access_apps_edit", "access_org_read");
			const { s, client } = await this.writable(needs);
			if (!s.tunnel)
				throw new NeoError("UNAVAILABLE", "Create the tunnel first");
			const d = this.deps(s, client);
			try {
				// Nothing is written until both halves can be done: the record must be one that can be rewritten, and the
				// Access application must not be somebody else's. The application is made first, so that a refusal (a foreign
				// application for the name) leaves the DNS record exactly as it was.
				const found = await dns.checkTakeOver(d.dns, row.hostname);
				const policy = row.access as AccessPolicy;
				let appId = row.accessAppId;
				if (policy.mode === "access" && !appId) {
					const idpIds = await this.idpIdsFor(d, policy);
					const app = await access.ensureApp(d.access, row.hostname, policy, {
						sessionDuration: s.sessionDuration,
						idpIds,
					});
					this.adoptApp(row, app);
					appId = app.id;
					this.o.audit(
						"cloudflare.access.idps",
						`${row.hostname}: ${this.idpLabels(idpIds)}`,
					);
				}
				const comment = dns.ownerComment(row.kind, row.id);
				// A record that is gone since the conflict was noticed is simply created: there is nothing left to take over.
				const recordId = found
					? await dns.takeOver(d.dns, row.hostname, s.tunnel.id, comment)
					: await this.createRecord(d, row.hostname, s.tunnel.id, comment);
				this.setRow(row.id, {
					dnsRecordId: recordId,
					accessAppId: appId,
					dnsState: "ok",
				});
				await this.syncIngress(d);
			} catch (error) {
				return fail(error);
			}
			this.o.audit("cloudflare.hostname.takeover", row.hostname);
			return this.viewOf(row.id);
		});
	}

	/** The record of a name that has none (it never overwrites: a record that appeared meanwhile is a conflict). */
	private async createRecord(
		d: ReturnType<CloudflareService["deps"]>,
		hostname: string,
		tunnelId: string,
		comment: string,
	): Promise<string> {
		const made = await dns.ensureCname(d.dns, hostname, tunnelId, comment);
		if (made.state !== "ok")
			throw new NeoError(
				"CONFLICT",
				`${hostname} has a DNS record that is not neod's`,
			);
		return made.id;
	}

	/** A stack is gone: its names go with it, in Cloudflare too. */
	async removeForStack(stackId: string): Promise<void> {
		const rows = this.hostnamesOf(stackId);
		if (rows.length === 0) return;
		if (!this.hasToken || !this.settings().tunnel) {
			// Nothing was ever created in Cloudflare without a token; drop the rows.
			for (const r of rows)
				this.o.db
					.delete(publicHostname)
					.where(eq(publicHostname.id, r.id))
					.run();
			return;
		}
		await this.serial(async () => {
			const { s, client } = await this.writable(["tunnel_edit", "dns_edit"]);
			const d = this.deps(s, client);
			for (const row of rows) await this.dropRow(d, row);
		});
	}

	/** An HTTPS GET to the public URL from this server, 10 s. 3xx/401/403 count as up (Access answers before the stack). */
	async test(id: string): Promise<HostnameTestResult> {
		const row = this.row(id);
		const started = this.o.clock();
		let status: number | null = null;
		let error: string | null = null;
		let accessSignIn = false;
		try {
			const response = await (this.o.fetch ?? fetch)(
				`https://${row.hostname}/`,
				{
					method: "GET",
					redirect: "manual",
					signal: AbortSignal.timeout(10_000),
				},
			);
			status = response.status;
			accessSignIn = isAccessSignIn(status, response.headers.get("location"));
			await response.body?.cancel();
		} catch (e) {
			error =
				e instanceof Error && e.name === "TimeoutError"
					? "no answer in 10 s"
					: "could not connect";
		}
		const ms = this.o.clock() - started;
		const ok =
			status !== null && (status < 400 || status === 401 || status === 403);
		this.setRow(id, {
			lastCheck: { at: this.o.clock(), status, ms, ok, error },
		});
		return {
			ok,
			status,
			ms,
			error,
			...(accessSignIn ? { accessSignIn } : {}),
		};
	}

	// ---- hooks hostname (owner decision 3) ----

	/** `neo-hooks.<base>`: routes only `/hooks/*`, never behind Access (GitHub cannot log in). Null until it exists. */
	hooksHostname(): string | null {
		const row = this.rows().find(
			(r) => r.kind === "hooks" && r.enabled && r.dnsState === "ok",
		);
		return row?.hostname ?? null;
	}

	async ensureHooks(): Promise<string | null> {
		const existing = this.rows().find((r) => r.kind === "hooks");
		if (existing) return existing.dnsState === "ok" ? existing.hostname : null;
		if (!this.hasToken || !this.settings().tunnel) return null;
		return this.serial(async () => {
			const view = await this.addRow({
				kind: "hooks",
				stackId: null,
				label: HOOKS_LABEL,
				service: null,
				port: null,
				policy: { mode: "public" },
				stackName: null,
			});
			return view.dns === "ok" ? view.hostname : null;
		});
	}

	// ---- neo Drop's public hostname ----

	/**
	 * `<label>.<base>`: the public name of neo Drop's links. Public, never behind Access (a guest has no login); it goes to
	 * neo-drop-public, never to the panel's listener. Null until it exists and answers.
	 */
	dropHostname(): string | null {
		const row = this.rows().find((r) => r.kind === "drop");
		return row?.enabled && row.dnsState === "ok" ? row.hostname : null;
	}

	/** What Drop's settings page shows before the name exists: whether a name can be made, under which domain, and why not. */
	dropAvailability(): { base: string | null; reason: string | null } {
		const base = this.names()?.base ?? null;
		if (!base)
			return {
				base: null,
				reason:
					"Set the base domain in Settings > Network first: public names are one level below it",
			};
		if (!this.hasToken || !this.settings().tunnel)
			return {
				base,
				reason: "Set up the Cloudflare tunnel in Settings first",
			};
		return { base, reason: null };
	}

	/**
	 * Makes the public name `<label>.<base>` for Drop: the DNS record and the tunnel entry, no Access application. A name that
	 * is taken (a stack's, the panel's, a record that is not neo's) is refused and nothing is left behind. Returns the hostname.
	 */
	async publishDrop(label: string): Promise<string> {
		return this.publishOwnName("drop", label);
	}

	/** Removes the Drop name: the tunnel entry first (nothing reaches it), then the record. Nothing happens when there is none. */
	async unpublishDrop(): Promise<void> {
		return this.unpublishOwnName("drop");
	}

	// ---- the public sign-in's hostname ----

	/**
	 * `<label>.<base>`: the public name of the sign-in for apps (`app-login.provider`). Public, never behind Access (it is
	 * what Access signs people in with); it goes to neo-signin-public, never to the panel's listener. Null until it exists
	 * and answers.
	 */
	signInHostname(): string | null {
		const row = this.rows().find((r) => r.kind === "signin");
		return row?.enabled && row.dnsState === "ok" ? row.hostname : null;
	}

	/** The sign-in's name when it is there and `signInHostname` does not give it: switched off or without a good record. */
	signInBroken(): string | null {
		const row = this.rows().find((r) => r.kind === "signin");
		if (!row || (row.enabled && row.dnsState === "ok")) return null;
		return row.hostname;
	}

	/** As `publishDrop`, for the sign-in. */
	async publishSignIn(label: string): Promise<string> {
		return this.publishOwnName("signin", label);
	}

	async unpublishSignIn(): Promise<void> {
		return this.unpublishOwnName("signin");
	}

	/** The one name of a public service of neod's own. */
	private async publishOwnName(
		kind: "drop" | "signin",
		label: string,
	): Promise<string> {
		const what = kind === "drop" ? "Drop" : "The sign-in";
		const checked = DnsLabel.safeParse(label);
		if (!checked.success)
			throw new NeoError(
				"INVALID",
				"A name is lowercase letters, digits and dashes, up to 63 characters",
			);
		return this.serial(async () => {
			if (this.rows().some((r) => r.kind === kind))
				throw new NeoError("CONFLICT", `${what} already has a public hostname`);
			const view = await this.addRow({
				kind,
				stackId: null,
				label: checked.data,
				service: null,
				port: null,
				policy: { mode: "public" },
				stackName: null,
			});
			if (view.dns !== "ok") {
				// A foreign DNS record: the row would stay unrouted. It is not kept; the owner picks another name.
				const { s, client } = await this.writable(["tunnel_edit", "dns_edit"]);
				await this.dropRow(this.deps(s, client), this.row(view.id));
				throw new NeoError(
					"CONFLICT",
					`${view.hostname} already has a DNS record that is not neod's. Choose another name`,
				);
			}
			return view.hostname;
		});
	}

	private async unpublishOwnName(kind: "drop" | "signin"): Promise<void> {
		await this.serial(async () => {
			const row = this.rows().find((r) => r.kind === kind);
			if (!row) return;
			const { s, client } = await this.writable(["tunnel_edit", "dns_edit"]);
			await this.dropRow(this.deps(s, client), row);
			this.o.audit(`cloudflare.hostname.remove ${kind}`, row.hostname);
		});
	}

	private usesWebhooks(): boolean {
		return this.o.stacks.list().some((s) => s.autoDeploy.mode === "webhook");
	}

	// ---- the panel (3.12) ----

	/** The panel's published state, for the gate and the origin list. */
	panelState(): {
		enabled: boolean;
		hostname: string | null;
		aud: string | null;
		teamDomain: string | null;
	} {
		this.loadPanelAud();
		const s = this.settings();
		const row = this.rows().find((r) => r.kind === "panel");
		const enabled = Boolean(
			s.panel?.enabled && row?.enabled && row.dnsState === "ok",
		);
		return {
			enabled,
			hostname: row?.hostname ?? null,
			aud: s.panel ? this.panelAud : null,
			teamDomain: s.teamDomain,
		};
	}

	private panelAud: string | null = null;

	/** The verifier the gate uses for the panel application's audience; null when the panel is not published. */
	panelGate(): { aud: string; verifier: JwtVerifier; hostname: string } | null {
		const st = this.panelState();
		const verifier = this.verifier();
		if (!st.enabled || !st.aud || !st.hostname || !verifier) return null;
		return { aud: st.aud, verifier, hostname: st.hostname };
	}

	/** Origins the panel answers on while published (fed to `registerOriginSource`). */
	panelOrigins(): string[] {
		const st = this.panelState();
		return st.enabled && st.hostname ? [`https://${st.hostname}`] : [];
	}

	/** `ownIds`: the login methods the caller is about to give the panel (the panel's saved ones otherwise). */
	private async gateStatus(
		s0: CloudflareSettings,
		ownIds?: readonly string[] | undefined,
	): Promise<{ ok: boolean; reason: string | null }> {
		if (!s0.tunnel)
			return { ok: false, reason: "Create the Cloudflare tunnel first" };
		if (!s0.teamDomain)
			return {
				ok: false,
				reason: "Set up Cloudflare Access (the team domain) first",
			};
		const own = ownIds ?? s0.panel?.idpIds;
		if (!own?.length && s0.idps.defaultIds === null) await this.ensureKnown();
		const s = this.settings();
		if (!own?.length && this.cachedDefault(s).length === 0)
			return { ok: false, reason: PANEL_GATE_NO_LOGIN_METHODS };
		if (s.health?.missing.includes("access_apps_edit"))
			return { ok: false, reason: "The token lacks the Access permission" };
		const verifier = this.verifier();
		if (!verifier || !(await verifier.probe()))
			return { ok: false, reason: "neod cannot fetch the Access signing keys" };
		return { ok: true, reason: null };
	}

	/** Publish or unpublish the panel at `<label>.<base>`. Publishing needs Access, an allowed e-mail and the JWKS. */
	async panel(input: PanelPublishInput): Promise<CloudflareStatus> {
		const names = this.requireNames();
		if (input.zone !== names.base)
			throw new NeoError(
				"INVALID",
				`Public names live directly under ${names.base}`,
			);
		return this.serial(async () => {
			const existing = this.rows().find((r) => r.kind === "panel");
			if (!input.enabled) {
				if (existing) {
					const { s, client } = await this.writable([
						"tunnel_edit",
						"dns_edit",
					]);
					await this.dropRow(this.deps(s, client), existing);
				}
				this.panelAud = null;
				this.o.secrets.delete("cloudflare/panel-aud");
				this.patch({ panel: null });
				this.o.audit("cloudflare.panel.unpublished");
				return this.status();
			}
			const s0 = this.settings();
			const gate = await this.gateStatus(s0, input.idpIds);
			if (!gate.ok)
				throw new NeoError(
					"FORBIDDEN",
					gate.reason ?? "Cannot publish the panel",
				);
			const policy: AccessPolicy = {
				mode: "access",
				emails: input.emails,
				...(input.idpIds ? { idpIds: input.idpIds } : {}),
			};
			if (existing) {
				// The login methods are checked live before the published panel is taken down: a provider that vanished must
				// not leave the panel unpublished (and its owner locked out) by a republish.
				const { s, client } = await this.writable([
					"tunnel_edit",
					"dns_edit",
					"access_org_read",
				]);
				const d = this.deps(s, client);
				try {
					await this.idpIdsFor(d, policy);
				} catch (error) {
					return fail(error);
				}
				// checked before the old name goes: `addRow` would refuse it only afterwards
				await assertNotTheMethodsName(
					this.o.db,
					`${input.label}.${this.requireNames().base}`,
					(run) => run(d.access),
				);
				await this.dropRow(d, existing);
			}
			const view = await this.addRow({
				kind: "panel",
				stackId: null,
				label: input.label,
				service: null,
				port: null,
				policy,
				stackName: null,
			});
			if (view.dns !== "ok") {
				// The row stays visible as a conflict; the panel is not published.
				throw new NeoError(
					"CONFLICT",
					`${view.hostname} has a DNS record that is not neod's`,
				);
			}
			const { s, client } = await this.writable(["access_apps_edit"]);
			const d = this.deps(s, client);
			const row = this.rows().find((r) => r.kind === "panel");
			if (!row?.accessAppId)
				throw new NeoError(
					"UNAVAILABLE",
					"The Access application was not created",
				);
			this.panelAud = await access.appAud(d.access, row.accessAppId);
			this.o.secrets.put("cloudflare/panel-aud", this.panelAud);
			this.patch({
				panel: {
					label: input.label,
					emails: input.emails,
					enabled: true,
					...(input.idpIds ? { idpIds: input.idpIds } : {}),
				},
			});
			this.o.audit("cloudflare.panel.published", view.hostname);
			return this.status();
		});
	}

	/** The panel's audience tag survives a restart in the vault (it is not secret, but it is neo's to trust). */
	private loadPanelAud(): void {
		if (!this.panelAud && this.o.secrets.available)
			this.panelAud =
				this.o.secrets.get("cloudflare/panel-aud")?.reveal() ?? null;
	}

	/** The domains a new public name can live under, without asking Cloudflare: empty while publishing is not set up. */
	publicZones(): string[] {
		const s = this.settings();
		const names = this.names();
		return names && this.hasToken && s.account && s.zone && s.tunnel
			? [names.base]
			: [];
	}

	// ---- status and attention ----

	/**
	 * What publishing is now. `stored`: from what neod holds, with nothing asked of Cloudflare (for places that only want
	 * to know what is set up): the tunnel's state is the last one read, and the gate of the panel is not checked.
	 */
	async status({ stored = false } = {}): Promise<CloudflareStatus> {
		this.loadPanelAud();
		if (!stored && this.settings().teamDomain) await this.ensureKnown();
		const s = this.settings();
		const h = s.health;
		const panelRow = this.rows().find((r) => r.kind === "panel");
		let conn = this.lastTunnelState;
		if (
			!stored &&
			s.tunnel &&
			this.hasToken &&
			h?.valid &&
			this.o.clock() - this.lastTunnelAt > 15_000
		) {
			try {
				const d = this.deps(s, this.client());
				conn = await tunnel.connections(d.tunnel, s.tunnel.id);
				this.lastTunnelState = conn;
				this.lastTunnelAt = this.o.clock();
			} catch {
				// the earlier state stays; status must not fail because Cloudflare is slow
			}
		}
		const gate =
			this.hasToken && !stored
				? await this.gateStatus(s).catch(() => ({
						ok: false,
						reason: "Not checked",
					}))
				: {
						ok: false,
						reason: this.hasToken
							? "Not checked"
							: "Set the Cloudflare token first",
					};
		return {
			configured: this.hasToken,
			token: h
				? {
						valid: h.valid,
						scopes: REQUIRED_SCOPES.map((scope) => ({
							scope: SCOPE_LABEL[scope],
							ok: h.valid && !h.missing.includes(scope),
						})),
						checkedAt: h.checkedAt,
						last4: this.tokenLast4(),
					}
				: null,
			account: s.account,
			zones: s.zone ? [s.zone.name] : [],
			tunnel: s.tunnel
				? {
						id: s.tunnel.id,
						name: s.tunnel.name,
						state: conn?.state ?? "inactive",
						connections: conn?.connections ?? 0,
						since: conn?.since ?? null,
						version: conn?.version ?? null,
					}
				: null,
			access: {
				teamDomain: s.teamDomain,
				idps: {
					defaultIds: this.cachedDefault(s),
					chosen: s.idps.defaultIds !== null,
					known: s.idps.known,
					checkedAt: s.idps.checkedAt,
				},
				defaultEmails: s.defaultEmails,
				sessionDuration: s.sessionDuration,
			},
			panel: {
				hostname: panelRow?.hostname ?? null,
				idpIds: s.panel?.idpIds ?? null,
				label: s.panel?.label ?? null,
				emails: s.panel?.emails ?? [],
				enabled: Boolean(s.panel?.enabled && panelRow?.enabled),
				gate,
			},
			hooksHostname: this.hooksHostname(),
			health: s.healthReport,
		};
	}

	/** What the Settings page shows as "config": the ingress list neo keeps in Cloudflare. */
	config(): { ingress: Array<{ hostname: string; service: string }> } {
		const service = tunnel.tunnelService(this.o.caddyPort);
		return {
			ingress: [...new Set(this.ingressHostnames())]
				.sort()
				.map((hostname) => ({ hostname, service })),
		};
	}

	attention(): AttentionItem[] {
		const items: AttentionItem[] = [];
		const s = this.settings();
		const href = "/settings/cloudflare";
		if (this.hasToken && s.health) {
			if (!s.health.valid)
				items.push({
					id: "cloudflare-token-invalid",
					level: "error",
					title: "The Cloudflare token is no longer valid",
					detail:
						"Public names are paused. Paste a new token in Settings > Cloudflare.",
					href,
				});
			else if (s.health.missing.length > 0)
				items.push({
					id: "cloudflare-scopes",
					level: "warn",
					title: "The Cloudflare token lacks permissions",
					detail: `Missing: ${s.health.missing.map((m) => SCOPE_LABEL[m]).join("; ")}. Changes to public names are paused.`,
					href,
				});
		}
		if (this.lastError)
			items.push({
				id: "cloudflare-reconcile",
				level: "warn",
				title: "Cloudflare could not be checked",
				detail: this.lastError,
				href,
			});
		// The health report says more than the state of a row does (what is in the way, what to do): a name it has a finding
		// for is told by the finding; the row's own item stays for a name the report could not judge.
		const report = s.healthReport;
		const covered = new Set(
			(report?.findings ?? []).flatMap((f) =>
				f.severity !== "info" && f.hostnameId ? [f.hostnameId] : [],
			),
		);
		for (const r of this.rows())
			if (
				!covered.has(r.id) &&
				(r.dnsState === "conflict" ||
					r.dnsState === "missing" ||
					r.dnsState === "error")
			)
				items.push({
					id: `cloudflare-dns:${r.hostname}`,
					level: "warn",
					title: `${r.hostname}: DNS needs attention`,
					detail:
						r.dnsState === "conflict"
							? "A DNS record that neod did not create is in the way. Take it over, or remove it in Cloudflare."
							: "The DNS record is not as neod expects.",
					href,
				});
		const t = this.lastTunnelState;
		if (
			s.tunnel &&
			t &&
			t.connections === 0 &&
			this.ingressHostnames().length > 0
		)
			items.push({
				id: "cloudflare-tunnel-down",
				level: "error",
				title: "The Cloudflare tunnel is not connected",
				detail: "Public names are unreachable until cloudflared connects.",
				href,
			});
		// The report's own findings (the token and the tunnel have items of their own above). Errors first, a few at most.
		const fromReport = (report?.findings ?? [])
			.filter(
				(f) =>
					f.severity !== "info" &&
					!["token.invalid", "scope.missing", "tunnel.down"].includes(f.code),
			)
			.sort((a, b) =>
				a.severity === b.severity ? 0 : a.severity === "error" ? -1 : 1,
			);
		for (const f of fromReport.slice(0, MAX_HEALTH_ITEMS))
			items.push({
				id: `cloudflare-health:${f.id}`.slice(0, 200),
				level: f.severity === "error" ? "error" : "warn",
				title: (f.hostname ? `${f.hostname}: ${f.title}` : f.title).slice(
					0,
					300,
				),
				detail: f.message.slice(0, 500),
				href,
			});
		if (fromReport.length > MAX_HEALTH_ITEMS)
			items.push({
				id: "cloudflare-health-more",
				level: "warn",
				title: `${fromReport.length - MAX_HEALTH_ITEMS} more Cloudflare findings`,
				detail: "Open Settings > Cloudflare to see them all.",
				href,
			});
		return items;
	}

	// ---- reconcile ----

	start(): void {
		this.loadPanelAud();
		void this.reconcile();
		this.timer = setInterval(
			() => void this.reconcile(),
			this.o.reconcileMs ?? RECONCILE_MS,
		);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** The names the ingress carries, as one comparable string (a change means the list has to be put again). */
	private routedKey(): string {
		return [...new Set(this.ingressHostnames().map((h) => h.toLowerCase()))]
			.sort()
			.join("|");
	}

	/**
	 * What one pass over the names shares: the login methods that exist now (asked once, and only when a name needs them;
	 * the cache from before is what names a vanished provider) and the list of problems found.
	 */
	private rowContext(
		d: ReturnType<CloudflareService["deps"]>,
		s: CloudflareSettings,
	) {
		const known0 = s.idps.known;
		let liveIdps: Promise<IdentityProvider[]> | undefined;
		const live = () => {
			liveIdps ??= this.refreshIdps(d);
			return liveIdps;
		};
		const idpsOf = async (policy: AccessPolicy) =>
			access.effectiveIdpIds({
				live: await live(),
				selected: policy.mode === "access" ? policy.idpIds : undefined,
				defaults: this.settings().idps.defaultIds,
				known: known0,
			});
		const problems: string[] = [];
		const problem = (hostname: string, error: unknown) => {
			problems.push(`${hostname}: ${messageOf(error)}`);
			this.o.onError(error);
		};
		return { idpsOf, problems, problem };
	}

	/**
	 * One name, looked at again: what its DNS record is and, for a name behind Access, whether its application exists.
	 * Only neo's own objects are created or repaired; a foreign record (or application) puts the name in `conflict` and is
	 * left as it is. A `conflict` whose cause is gone moves on: to `ok` (the record is neo's again) or, if there is no
	 * record any more, to a new one.
	 */
	private async reconcileRow(
		d: ReturnType<CloudflareService["deps"]>,
		s: CloudflareSettings,
		row: HostRow,
		idpsOf: (policy: AccessPolicy) => Promise<string[]>,
		problem: (hostname: string, error: unknown) => void,
	): Promise<void> {
		const tunnelId = (s.tunnel as { id: string }).id;
		const policy = row.access as AccessPolicy;
		const comment = dns.ownerComment(row.kind, row.id);
		// A name whose machine is gone is looked at like a switched-off one: nothing is created for it, so a record or an
		// application the owner deleted in the Cloudflare dashboard stays deleted.
		const enabled = row.enabled && !this.machineGone(row);
		const seen = await dns.inspect(d.dns, row.hostname, tunnelId, comment);
		const conflict = () => {
			if (row.dnsState !== "conflict")
				this.setRow(row.id, { dnsState: "conflict" });
		};
		/** The Access application of a name that needs one (never route a name that should have a login without it). */
		const ensureAccess = async (): Promise<boolean> => {
			if (policy.mode !== "access") return true;
			try {
				if (!s.teamDomain)
					throw new NeoError("FORBIDDEN", "Cloudflare Access is not set up");
				const app = await access.ensureApp(d.access, row.hostname, policy, {
					sessionDuration: s.sessionDuration,
					idpIds: await idpsOf(policy),
					existingId: row.accessAppId,
				});
				this.adoptApp(row, app);
				return true;
			} catch (error) {
				problem(row.hostname, error);
				// An application that is not neo's keeps the name out of use until the owner removes it.
				if (error instanceof NeoError && error.code === "CONFLICT") conflict();
				return false;
			}
		};

		// Foreign, or tagged by another row or another neo installation: never written here (only the owner takes it over).
		if (seen.kind === "foreign" || seen.kind === "other-neo") {
			conflict();
			return;
		}
		if (seen.kind === "missing") {
			if (!enabled) {
				// Nothing to create for a disabled name; a conflict that is gone is not one any more.
				if (row.dnsState === "conflict")
					this.setRow(row.id, { dnsState: "pending" });
				return;
			}
			if (!(await ensureAccess())) return;
			const made = await dns.ensureCname(
				d.dns,
				row.hostname,
				tunnelId,
				comment,
			);
			this.setRow(row.id, {
				dnsState: made.state === "ok" ? "ok" : "conflict",
				dnsRecordId: made.state === "ok" ? made.id : row.dnsRecordId,
			});
			return;
		}
		// The record is neo's (it carries the tag).
		if (enabled) {
			if (
				policy.mode === "access" &&
				!row.accessAppId &&
				!(await ensureAccess())
			)
				return;
			if (seen.kind !== "ok") {
				// neo's own record points elsewhere or lost the proxy: put it back.
				await dns.ensureCname(d.dns, row.hostname, tunnelId, comment);
				this.o.audit("cloudflare.dns.repaired", row.hostname);
			}
		} else if (seen.kind === "wrong-target") {
			return;
		}
		if (row.dnsState !== "ok" || row.dnsRecordId !== seen.record.id)
			this.setRow(row.id, { dnsState: "ok", dnsRecordId: seen.record.id });
	}

	/**
	 * The Access application of a name behind Access, brought back when its login methods differ from the effective list or
	 * when it is gone (Cloudflare's side). A conflicting application (not neo's) is never touched: the name goes to `conflict`
	 * and is no longer routed until the owner removes it.
	 */
	private async repairAccessRow(
		d: ReturnType<CloudflareService["deps"]>,
		s: CloudflareSettings,
		row: HostRow,
		idpsOf: (policy: AccessPolicy) => Promise<string[]>,
		problem: (hostname: string, error: unknown) => void,
	): Promise<void> {
		const policy = row.access as AccessPolicy;
		if (policy.mode !== "access" || !row.accessAppId) return;
		if (!s.teamDomain || row.dnsState === "conflict") return;
		// the machine is gone: an application deleted in the dashboard is not brought back
		if (this.machineGone(row)) return;
		try {
			const idpIds = await idpsOf(policy);
			if (!(await access.appIdpDrift(d.access, row.accessAppId, idpIds)))
				return;
			const app = await access.ensureApp(d.access, row.hostname, policy, {
				sessionDuration: s.sessionDuration,
				idpIds,
				existingId: row.accessAppId,
			});
			this.adoptApp(row, app);
			this.o.audit(
				"cloudflare.access.idps.repaired",
				`${row.hostname}: ${this.idpLabels(idpIds)}`,
			);
		} catch (error) {
			problem(row.hostname, error);
			if (error instanceof NeoError && error.code === "CONFLICT")
				this.setRow(row.id, { dnsState: "conflict", accessAppId: null });
		}
	}

	// ---- health report ----

	/**
	 * For the overview, with sign-in to apps on: the public names behind Access where the last report found a rule neod did
	 * not make, with what it covers. neod checks Cloudflare's pass of its own application itself and refuses what such a
	 * rule lets through.
	 */
	outsideRules(): AttentionItem[] {
		const report = this.settings().healthReport;
		if (!report) return [];
		const rows = new Map(this.rows().map((r) => [r.id, r]));
		const where = "Cloudflare Zero Trust (Access > Applications)";
		return report.findings.flatMap((f) => {
			const row = f.hostnameId ? rows.get(f.hostnameId) : undefined;
			const access = AccessPolicy.safeParse(row?.access);
			if (!f.outside || !row?.enabled || access.data?.mode !== "access")
				return [];
			const { what } = f.outside;
			const says = `neod does not let visitors into ${what} without the sign-in of ${row.hostname}'s own application, although a Cloudflare rule of yours covers it.`;
			return [
				{
					id: `cloudflare-outside:${f.id}`.slice(0, 200),
					level: "warn" as const,
					title: `${row.hostname}: a Cloudflare rule neod did not make`.slice(
						0,
						300,
					),
					detail: `${says} Change it in ${where}.`.slice(0, 1000),
					href: "/settings/cloudflare",
				},
			];
		});
	}

	/** The last report (a quiet read: nothing is asked of Cloudflare). */
	healthReport(): HealthReport | null {
		return this.settings().healthReport;
	}

	/**
	 * Reads Cloudflare (GET only) and judges it: the findings replace the stored report. It never writes to Cloudflare and
	 * never changes a row, so it is safe to run whenever the owner asks. A failure keeps the report from before.
	 */
	async refreshReport(): Promise<HealthReport | null> {
		if (!this.hasToken) {
			if (this.settings().healthReport) this.patch({ healthReport: null });
			return null;
		}
		try {
			return await this.serial(() => this.computeReport());
		} catch (error) {
			this.o.onError(error);
			return this.settings().healthReport;
		}
	}

	/** The token is probed again, then the report is made (Settings > Cloudflare > Health > Re-check). */
	async recheckHealth(): Promise<HealthReport | null> {
		if (!this.hasToken) return null;
		try {
			await this.serial(() => this.checkHealth());
		} catch {
			// the earlier token answer stays; the report says what it can
		}
		return this.refreshReport();
	}

	private async computeReport(): Promise<HealthReport | null> {
		const s = this.settings();
		const checkedAt = this.o.clock();
		const store = (findings: HealthFinding[]) => {
			const report: HealthReport = { checkedAt, findings };
			this.patch({ healthReport: report });
			return report;
		};
		if (!s.health) return null;
		if (!s.health.valid) return store([tokenInvalidFinding()]);
		if (!s.tunnel || !s.account || !s.zone || !this.names()) return store([]);
		const d = this.deps(s, this.client());
		const rows: RowFacts[] = this.rows().map((r) => ({
			id: r.id,
			hostname: r.hostname,
			kind: r.kind,
			// a name whose machine is gone is not repaired (see reconcileRow), so it raises no finding either
			enabled: r.enabled && !this.machineGone(r),
			dnsState: r.dnsState,
			policy: r.access as AccessPolicy,
			accessAppId: r.accessAppId,
			lastCheck: (r.lastCheck as RowFacts["lastCheck"]) ?? null,
		}));
		const input = await collect({
			deps: d,
			missing: s.health.missing,
			tunnelId: s.tunnel.id,
			caddyPort: this.o.caddyPort,
			rows,
			routed: this.ingressHostnames().map((h) => h.toLowerCase()),
			teamDomain: s.teamDomain,
			sessionDuration: s.sessionDuration,
			defaultIds: s.idps.defaultIds,
			knownIdps: s.idps.known,
			needsAccess: s.teamDomain !== null,
		});
		return store(evaluate(input));
	}

	/**
	 * A safe repair the owner asked for from a finding. Each one only touches what neo created: the ingress list (neo's
	 * alone), neo's own Access application and allow policy, or one name's sync (which never overwrites a foreign record or
	 * application). The report is made again afterwards, whether the repair worked or not.
	 */
	async fix(input: HealthFixInput): Promise<HealthReport | null> {
		let failure: unknown;
		try {
			await this.serial(() => this.runFix(input));
		} catch (error) {
			failure = error;
		}
		const report = await this.refreshReport();
		if (failure) throw failure;
		return report;
	}

	private async runFix(input: HealthFixInput): Promise<void> {
		if (input.fix === "resync-ingress") {
			const { s, client } = await this.writable(["tunnel_edit"]);
			try {
				await this.syncIngress(this.deps(s, client));
			} catch (error) {
				return fail(error);
			}
			this.o.audit("cloudflare.health.fix", "resync-ingress");
			return;
		}
		if (!input.hostnameId)
			throw new NeoError("INVALID", "Choose the name to repair");
		const row = this.row(input.hostnameId);
		const policy = row.access as AccessPolicy;
		const needs: RequiredScope[] = ["tunnel_edit", "dns_edit", "zone_read"];
		if (policy.mode === "access")
			needs.push("access_apps_edit", "access_org_read");
		const { s, client } = await this.writable(needs);
		if (!s.tunnel) throw new NeoError("UNAVAILABLE", "Create the tunnel first");
		const d = this.deps(s, client);
		const ctx = this.rowContext(d, s);
		try {
			if (input.fix === "repair-access") {
				if (policy.mode !== "access" || !row.accessAppId)
					throw new NeoError(
						"INVALID",
						"That name has no Access application of neod's to repair",
					);
				if (!s.teamDomain)
					throw new NeoError("FORBIDDEN", "Set up Cloudflare Access first");
				// Only neo's own application is rewritten, whatever id the database holds.
				const own = await access.ownApp(d.access, row.accessAppId);
				if (!own)
					throw new NeoError(
						"NOT_FOUND",
						"The application is gone: use the repair of the name instead",
					);
				const idpIds = await ctx.idpsOf(policy);
				const app = await access.ensureApp(d.access, row.hostname, policy, {
					sessionDuration: s.sessionDuration,
					idpIds,
					existingId: row.accessAppId,
				});
				this.adoptApp(row, app);
			} else {
				const before = this.routedKey();
				await this.reconcileRow(d, s, row, ctx.idpsOf, ctx.problem);
				await this.repairAccessRow(
					d,
					s,
					this.row(row.id),
					ctx.idpsOf,
					ctx.problem,
				);
				if (this.routedKey() !== before) await this.syncIngress(d);
				if (ctx.problems.length > 0)
					throw new NeoError("CONFLICT", ctx.problems.join("; "));
			}
		} catch (error) {
			return fail(error);
		}
		this.o.audit(`cloudflare.health.fix ${input.fix}`, row.hostname);
	}

	/** Ingress = the database, DNS records and Access applications present; drift is repaired and audited. */
	async reconcile(): Promise<void> {
		if (!this.hasToken) return;
		try {
			await this.serial(async () => {
				await this.checkHealth();
				const s = this.settings();
				if (!s.tunnel || !s.health?.valid || s.health.missing.length > 0) {
					this.lastError = null;
					return;
				}
				const client = this.client();
				const d = this.deps(s, client);
				// first, so the passes below do not repair what is about to go
				await this.dropOrphanMachineRows(d);
				const owned = this.ingressHostnames();
				const remote = await tunnel.getIngress(d.tunnel, s.tunnel.id);
				const expected = tunnel.hashIngress(
					tunnel.desiredIngress(owned, this.o.caddyPort),
				);
				const drift = tunnel.detectDrift(remote, expected, owned);
				if (drift.drifted) {
					await this.putIngressFromRows(d.tunnel, s.tunnel.id);
					this.o.audit(
						`cloudflare.ingress.repaired missing=${drift.missing.length} unexpected=${drift.unexpected.length}`,
					);
				}
				const routedBefore = this.routedKey();
				// One name's problem is reported and the others are still repaired.
				const { idpsOf, problems, problem } = this.rowContext(d, s);
				// Every name is looked at again, a conflict included: the cause of one may be gone (the foreign record or
				// application was deleted), and the name then moves on by itself.
				for (const row of this.rows()) {
					try {
						await this.reconcileRow(d, s, row, idpsOf, problem);
					} catch (error) {
						problem(row.hostname, error);
					}
				}
				// An application whose login methods differ from the effective list (changed in Cloudflare, or a default that
				// could not be applied earlier) is brought back; an empty list on Cloudflare's side would mean every provider.
				for (const row of this.rows())
					await this.repairAccessRow(d, s, row, idpsOf, problem);
				// A name that was taken up (or let go) in the passes above changes the ingress list.
				if (this.routedKey() !== routedBefore) {
					await this.putIngressFromRows(d.tunnel, s.tunnel.id);
					this.o.audit("cloudflare.ingress.repaired names changed");
				}
				await this.o.refreshTunnel();
				this.lastError =
					problems.length > 0
						? `Cloudflare Access: ${problems.join("; ")}`
						: null;
			});
			if (this.usesWebhooks() && !this.rows().some((r) => r.kind === "hooks"))
				await this.ensureHooks();
		} catch (error) {
			this.lastError =
				error instanceof NeoError || error instanceof CloudflareError
					? error.message
					: "Cloudflare check failed";
			this.o.onError(error);
		}
		// The health report is read-only and has its own failure handling: it runs after every pass, repaired or not.
		await this.refreshReport();
	}
}

async function undoApp(
	d: { access: access.AccessDeps },
	appId: string | null,
): Promise<void> {
	if (appId) await access.removeApp(d.access, appId);
}

/** A redirect to a team's Cloudflare Access: what a visitor who is not signed in gets at a name behind it. */
function isAccessSignIn(status: number, location: string | null): boolean {
	if (status < 300 || status > 399 || !location) return false;
	const to = URL.parse(location);
	return (
		to?.protocol === "https:" && to.hostname.endsWith(".cloudflareaccess.com")
	);
}

/**
 * `owner.stack` is the stack of a stack name; for the panel and hooks it is the kind (the name those rows always had).
 * `owner.machine` is the machine of a machine name.
 */
export function rowView(
	row: HostRow,
	owner: { stack: string | null; machine: string | null; orphan?: true },
): PublicHostname {
	const label = row.hostname.endsWith(`.${row.zone}`)
		? row.hostname.slice(0, -(row.zone.length + 1))
		: row.hostname;
	return {
		label,
		zone: row.zone,
		service: row.service ?? "",
		port: row.port ?? 1,
		access: row.access as PublicHostname["access"],
		id: row.id,
		hostname: row.hostname,
		stack: owner.stack,
		machine: owner.machine,
		target:
			row.kind === "machine" && row.machineHost && row.port && row.machineScheme
				? {
						host: row.machineHost,
						port: row.port,
						scheme: row.machineScheme,
						tlsInsecure: row.machineTlsInsecure === true,
					}
				: null,
		...(owner.orphan ? { orphan: true } : {}),
		enabled: row.enabled,
		dns: row.dnsState as PublicHostname["dns"],
		lastCheck: (row.lastCheck as PublicHostname["lastCheck"]) ?? null,
	};
}

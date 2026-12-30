import {
	chmodSync,
	closeSync,
	fsyncSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { HostAddresses, NeoUnit, UnitControl } from "@neo/host";
import {
	DEFAULT_DNS_SETTINGS,
	DnsInstanceSettings,
	type DnsInstanceStatus,
	type DnsMode,
	type DnsStatus,
	DnsUpstream,
	type GatewayNames,
	isForwardable,
	isPrivateIpv4,
	NeoError,
	type VerifyResult,
	zoneOf,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import type { GatewayService } from "../gateway/service.js";
import { renderDnsmasqConf, renderLockedDnsmasqConf } from "./render.js";
import { type QueryA, queryA } from "./resolver.js";
import {
	PUBLIC_RESOLVER,
	TAILSCALE_RESOLVER,
	verifyLan,
	verifyTailscale,
} from "./verify.js";

export { PUBLIC_RESOLVER, TAILSCALE_RESOLVER };

const SETTINGS_KEY = "dns";
export const DEFAULT_DNS_DIR = "/var/lib/neo-gateway/dns";
/** Where the LAN instance forwards when the host has no usable resolver of its own and the owner set none. */
export const FALLBACK_UPSTREAMS = ["1.1.1.1", "9.9.9.9"] as const;

const UNIT: Record<DnsMode, NeoUnit> = {
	tailscale: "neo-dns-ts.service",
	lan: "neo-dns-lan.service",
};
const FILE: Record<DnsMode, string> = { tailscale: "ts.conf", lan: "lan.conf" };
const MODES: DnsMode[] = ["tailscale", "lan"];

export interface DnsService {
	/** Whether the instance should run now; null when it is switched on and could not be set up, which its page explains. */
	wanted(mode: DnsMode): boolean | null;
	status(): Promise<DnsStatus>;
	setEnabled(mode: DnsMode, enabled: boolean): Promise<DnsStatus>;
	verify(mode: DnsMode): Promise<VerifyResult>;
	/** Sets the upstreams of the LAN instance (empty = the host's own resolvers). */
	updateLan(upstreams: string[]): Promise<DnsStatus>;
	/** Publishes `*.<zone>` as a public A record for the LAN address and turns the LAN instance off, or undoes both. */
	setPublicWildcard(enabled: boolean): Promise<DnsStatus>;
	/** The router (default gateway) and LAN address the guide shows. */
	guideContext(): Promise<{
		zone: string | null;
		lanIp: string | null;
		routerIp: string | null;
	}>;
	/** Brings an enabled instance back in line with the names and the addresses, now and then every 30 s. */
	start(): Promise<void>;
	stop(): void;
}

export interface DnsDeps {
	db: Db;
	clock: () => number;
	gateway: Pick<
		GatewayService,
		"names" | "status" | "onChange" | "publicWildcard"
	>;
	units: UnitControl;
	addresses: HostAddresses;
	/** Default `/var/lib/neo-gateway/dns`. */
	dir?: string;
	/**
	 * With the state lock configured: the folder on the readable root (`/etc/neo/unlock-dns`) where the locked-mode instances read
	 * their configuration, which only answers the panel's name (render.ts, renderLockedDnsmasqConf). Absent: nothing is written.
	 */
	lockedDir?: string;
	queryA?: QueryA;
	/** Default `1.1.1.1` and `100.100.100.100`; tests point them at fakes. */
	publicResolver?: string;
	tailscaleResolver?: string;
	reconcileMs?: number;
	/** The addresses of this host (a resolver at one of them is a loop). Default: none. */
	ownAddresses?: () => readonly string[];
	log?: { warn(o: object, m: string): void };
}

export function readDnsSettings(db: Db): DnsInstanceSettings {
	const row = db
		.select()
		.from(setting)
		.where(eq(setting.key, SETTINGS_KEY))
		.get();
	const stored = DnsInstanceSettings.safeParse(row?.value);
	return stored.success ? stored.data : structuredClone(DEFAULT_DNS_SETTINGS);
}

function writeFileAtomic(file: string, text: string): void {
	const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
	// The directory is setgid `neo:neo-dns`: the file belongs to the group of the dnsmasq user without a chown.
	const fd = openSync(tmp, "wx", 0o640);
	try {
		chmodSync(tmp, 0o640);
		writeSync(fd, text);
		fsyncSync(fd);
	} catch (error) {
		closeSync(fd);
		rmSync(tmp, { force: true });
		throw error;
	}
	closeSync(fd);
	renameSync(tmp, file);
}

type Desired =
	| {
			ok: true;
			conf: string;
			ip: string;
			names: GatewayNames;
			upstreams: string[];
	  }
	| { ok: false; message: string };

export class Dns implements DnsService {
	private readonly dir: string;
	private readonly query: QueryA;
	private readonly message: Record<DnsMode, string | null> = {
		tailscale: null,
		lan: null,
	};
	private timer: ReturnType<typeof setInterval> | undefined;
	private unsubscribe: (() => void) | undefined;
	private busy: Promise<unknown> = Promise.resolve();

	constructor(private readonly deps: DnsDeps) {
		this.dir = deps.dir ?? DEFAULT_DNS_DIR;
		this.query = deps.queryA ?? queryA;
	}

	// ---- settings and the file -------------------------------------------------------------------

	private settings(): DnsInstanceSettings {
		return readDnsSettings(this.deps.db);
	}

	private save(next: DnsInstanceSettings): void {
		const now = this.deps.clock();
		this.deps.db
			.insert(setting)
			.values({
				key: SETTINGS_KEY,
				value: DnsInstanceSettings.parse(next),
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: DnsInstanceSettings.parse(next), updatedAt: now },
			})
			.run();
	}

	private path(mode: DnsMode): string {
		return join(this.dir, FILE[mode]);
	}

	private current(mode: DnsMode): string | null {
		try {
			return readFileSync(this.path(mode), "utf8");
		} catch {
			return null;
		}
	}

	/** Serialises everything that writes a file or touches a unit. */
	private exclusive<T>(work: () => Promise<T>): Promise<T> {
		const run = this.busy.then(work, work);
		this.busy = run.catch(() => undefined);
		return run;
	}

	/** An instance runs when it is switched on and, for the LAN one, the public wildcard has not taken its place. */
	private shouldRun(mode: DnsMode, settings: DnsInstanceSettings): boolean {
		return mode === "tailscale"
			? settings.tailscale.enabled
			: settings.lan.enabled && !settings.lan.publicWildcard;
	}

	wanted(mode: DnsMode): boolean | null {
		if (!this.shouldRun(mode, this.settings())) return false;
		return this.current(mode) === null ? null : true;
	}

	/** Switches an instance off: the file goes (so the unit does not come back at boot) and the unit stops. */
	private async switchOff(mode: DnsMode): Promise<void> {
		rmSync(this.path(mode), { force: true });
		this.removeLocked(mode);
		await this.deps.units.stop(UNIT[mode]);
		this.message[mode] = null;
	}

	// ---- what the instance should look like -----------------------------------------------------

	private async ownAddresses(): Promise<string[]> {
		const [lan, ts] = await Promise.all([
			this.deps.addresses.lan().catch(() => null),
			this.deps.addresses.tailscale().catch(() => null),
		]);
		return [
			...(this.deps.ownAddresses?.() ?? []),
			...(lan ? [lan] : []),
			...(ts ? [ts] : []),
		];
	}

	/**
	 * The upstreams in use: the owner's list, else the host's own resolvers without this host's addresses and without
	 * loopback (the systemd-resolved stub among them), else two public resolvers.
	 */
	private async effectiveUpstreams(
		settings: DnsInstanceSettings,
	): Promise<string[]> {
		if (settings.lan.upstreams.length > 0) return [...settings.lan.upstreams];
		const own = new Set(await this.ownAddresses());
		const resolvers = (await this.deps.addresses.resolvers().catch(() => []))
			.filter((a) => isForwardable(a) && !own.has(a))
			.slice(0, 4);
		return resolvers.length > 0 ? resolvers : [...FALLBACK_UPSTREAMS];
	}

	private async desired(mode: DnsMode): Promise<Desired> {
		const names = this.deps.gateway.names();
		if (!names)
			return { ok: false, message: "Set up the gateway (names) first" };
		const ip =
			mode === "tailscale"
				? await this.deps.addresses.tailscale()
				: await this.deps.addresses.lan();
		if (!ip)
			return {
				ok: false,
				message:
					mode === "tailscale"
						? "Tailscale has no address; log in to Tailscale first"
						: "This host has no LAN address",
			};
		const upstreams =
			mode === "lan" ? await this.effectiveUpstreams(this.settings()) : [];
		return {
			ok: true,
			ip,
			names,
			upstreams,
			conf: renderDnsmasqConf({
				mode,
				listen: ip,
				zone: zoneOf(names),
				answer: ip,
				...(mode === "lan" ? { upstreams } : {}),
			}),
		};
	}

	// ---- the locked-mode instance (only with the state lock) -----------------------------------

	private lockedPath(mode: DnsMode): string | null {
		return this.deps.lockedDir ? join(this.deps.lockedDir, FILE[mode]) : null;
	}

	/**
	 * Keeps the locked-mode configuration (the panel's name only) next to the real one: written when it changed, never restarts
	 * anything (the locked instance runs only while the volume is closed). A failure is logged and does not stop the real instance.
	 */
	private syncLocked(
		mode: DnsMode,
		want: Extract<Desired, { ok: true }>,
	): void {
		const path = this.lockedPath(mode);
		if (path === null) return;
		try {
			const conf = renderLockedDnsmasqConf({
				mode,
				listen: want.ip,
				zone: zoneOf(want.names),
				answer: want.ip,
				...(mode === "lan" ? { upstreams: want.upstreams } : {}),
			});
			let current: string | null = null;
			try {
				current = readFileSync(path, "utf8");
			} catch {}
			if (current === conf) return;
			mkdirSync(dirname(path), { recursive: true, mode: 0o750 });
			writeFileAtomic(path, conf);
		} catch (error) {
			this.deps.log?.warn(
				{ name: error instanceof Error ? error.name : "unknown", mode },
				"the locked-mode dns configuration could not be written",
			);
		}
	}

	/** The instance is off: its locked-mode configuration goes too (the locked unit does not start without it). */
	private removeLocked(mode: DnsMode): void {
		const path = this.lockedPath(mode);
		if (path === null) return;
		try {
			rmSync(path, { force: true });
		} catch (error) {
			this.deps.log?.warn(
				{ name: error instanceof Error ? error.name : "unknown", mode },
				"the locked-mode dns configuration could not be removed",
			);
		}
	}

	/** Writes the configuration when it changed and restarts the unit; starts it when it is down. */
	private async converge(mode: DnsMode): Promise<void> {
		const want = await this.desired(mode);
		if (!want.ok) {
			this.message[mode] = want.message;
			return;
		}
		this.syncLocked(mode, want);
		const unit = UNIT[mode];
		if (this.current(mode) !== want.conf) {
			mkdirSync(this.dir, { recursive: true, mode: 0o750 });
			writeFileAtomic(this.path(mode), want.conf);
			await this.deps.units.restart(unit);
		} else if (!(await this.deps.units.isActive(unit))) {
			await this.deps.units.start(unit);
		}
		this.message[mode] = null;
	}

	async reconcile(): Promise<void> {
		await this.exclusive(async () => {
			const settings = this.settings();
			for (const mode of MODES) {
				if (!this.shouldRun(mode, settings)) {
					this.removeLocked(mode);
					continue;
				}
				try {
					await this.converge(mode);
				} catch (error) {
					this.message[mode] = "The DNS service could not be started";
					this.deps.log?.warn(
						{ name: error instanceof Error ? error.name : "unknown", mode },
						"dns reconcile failed",
					);
				}
			}
		});
	}

	// ---- the contract ---------------------------------------------------------------------------

	async status(): Promise<DnsStatus> {
		const settings = this.settings();
		const [ts, lan] = await Promise.all([
			this.deps.addresses.tailscale().catch(() => null),
			this.deps.addresses.lan().catch(() => null),
		]);
		const active = (mode: DnsMode) =>
			this.deps.units.isActive(UNIT[mode]).catch(() => false);
		const suspended = settings.lan.enabled && settings.lan.publicWildcard;
		const lanOn = settings.lan.enabled && !settings.lan.publicWildcard;
		const tailscale: DnsInstanceStatus = {
			enabled: settings.tailscale.enabled,
			active: await active("tailscale"),
			listen: settings.tailscale.enabled ? ts : null,
			answer: settings.tailscale.enabled ? ts : null,
			message: settings.tailscale.enabled ? this.message.tailscale : null,
		};
		return {
			tailscale,
			lan: {
				enabled: lanOn,
				active: await active("lan"),
				listen: lanOn ? lan : null,
				answer: lanOn ? lan : null,
				message: lanOn
					? this.message.lan
					: suspended
						? "Off while the public wildcard answers instead"
						: null,
			},
			lanSettings: {
				upstreams: settings.lan.upstreams,
				effective: await this.effectiveUpstreams(settings),
				publicWildcard: settings.lan.publicWildcard,
			},
		};
	}

	async setEnabled(mode: DnsMode, enabled: boolean): Promise<DnsStatus> {
		await this.exclusive(async () => {
			const settings = this.settings();
			const set = (on: boolean): DnsInstanceSettings =>
				mode === "tailscale"
					? { ...settings, tailscale: { enabled: on } }
					: { ...settings, lan: { ...settings.lan, enabled: on } };
			if (!enabled) {
				this.save(set(false));
				await this.switchOff(mode);
				return;
			}
			if (mode === "lan" && settings.lan.publicWildcard)
				throw new NeoError(
					"CONFLICT",
					"The public wildcard is on; turn it off before switching the LAN DNS on",
				);
			const want = await this.desired(mode);
			if (!want.ok) throw new NeoError("CONFLICT", want.message);
			try {
				this.save(set(true));
				await this.converge(mode);
			} catch (error) {
				// No half state: back to off, file gone.
				this.save(set(false));
				rmSync(this.path(mode), { force: true });
				this.removeLocked(mode);
				await this.deps.units.stop(UNIT[mode]).catch(() => undefined);
				if (error instanceof NeoError) throw error;
				throw new NeoError(
					"UNAVAILABLE",
					`The DNS service could not start; see: sudo journalctl -u ${UNIT[mode].replace(".service", "")}`,
				);
			}
		});
		return this.status();
	}

	async updateLan(upstreams: string[]): Promise<DnsStatus> {
		const parsed = DnsUpstream.array().max(4).safeParse(upstreams);
		if (!parsed.success)
			throw new NeoError(
				"INVALID",
				parsed.error.issues[0]?.message ??
					"Those are not addresses a resolver can be reached at",
			);
		const list = parsed.data;
		if (new Set(list).size !== list.length)
			throw new NeoError("INVALID", "An address is listed twice");
		const own = new Set(await this.ownAddresses());
		const self = list.find((a) => own.has(a));
		if (self)
			throw new NeoError(
				"INVALID",
				`${self} is an address of this host: queries would loop back to the LAN DNS`,
			);
		await this.exclusive(async () => {
			const settings = this.settings();
			this.save({ ...settings, lan: { ...settings.lan, upstreams: list } });
			if (this.shouldRun("lan", this.settings())) {
				try {
					await this.converge("lan");
				} catch {
					this.message.lan = "The DNS service could not be restarted";
				}
			}
		});
		return this.status();
	}

	async setPublicWildcard(enabled: boolean): Promise<DnsStatus> {
		await this.exclusive(async () => {
			const settings = this.settings();
			if (enabled === settings.lan.publicWildcard) return;
			if (enabled) {
				const lan = await this.deps.addresses.lan();
				if (!lan)
					throw new NeoError("CONFLICT", "This host has no LAN address");
				if (!isPrivateIpv4(lan))
					throw new NeoError(
						"CONFLICT",
						"The LAN address is not a private address; only a private address may be published",
					);
				// Cloudflare first: when it refuses, nothing here has changed.
				await this.deps.gateway.publicWildcard(lan);
				this.save({
					...settings,
					lan: { ...settings.lan, publicWildcard: true },
				});
				await this.switchOff("lan");
				return;
			}
			await this.deps.gateway.publicWildcard(null);
			this.save({
				...settings,
				lan: { ...settings.lan, publicWildcard: false },
			});
			if (this.shouldRun("lan", this.settings())) {
				try {
					await this.converge("lan");
				} catch {
					this.message.lan = "The DNS service could not be started";
				}
			}
		});
		return this.status();
	}

	async guideContext() {
		const names = this.deps.gateway.names();
		const [lanIp, routerIp] = await Promise.all([
			this.deps.addresses.lan().catch(() => null),
			this.deps.addresses.router().catch(() => null),
		]);
		return { zone: names ? zoneOf(names) : null, lanIp, routerIp };
	}

	async verify(mode: DnsMode): Promise<VerifyResult> {
		const names = this.deps.gateway.names();
		const base = {
			names,
			query: this.query,
			unitActive: await this.deps.units.isActive(UNIT[mode]).catch(() => false),
			certificate: (await this.deps.gateway.status()).certificate,
			publicResolver: this.deps.publicResolver,
			tailscaleResolver: this.deps.tailscaleResolver,
		};
		const checks =
			mode === "tailscale"
				? await verifyTailscale({
						...base,
						tailscaleIp: await this.deps.addresses
							.tailscale()
							.catch(() => null),
					})
				: await verifyLan({
						...base,
						lanIp: await this.deps.addresses.lan().catch(() => null),
						routerIp: await this.deps.addresses.router().catch(() => null),
						ownAddresses: await this.ownAddresses(),
						upstreams: await this.effectiveUpstreams(this.settings()),
						publicWildcard: this.settings().lan.publicWildcard,
					});
		return { mode, at: this.deps.clock(), checks };
	}

	// ---- life cycle -----------------------------------------------------------------------------

	async start(): Promise<void> {
		this.unsubscribe = this.deps.gateway.onChange(() => void this.reconcile());
		this.timer = setInterval(
			() => void this.reconcile(),
			this.deps.reconcileMs ?? 30_000,
		);
		this.timer.unref();
		await this.reconcile();
	}

	stop(): void {
		clearInterval(this.timer);
		this.timer = undefined;
		this.unsubscribe?.();
		this.unsubscribe = undefined;
	}
}

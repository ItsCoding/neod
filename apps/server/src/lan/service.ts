import { isIPv4 } from "node:net";
import type { LanDriver } from "@neo/host";
import {
	type AttentionItem,
	type LanAddInput,
	type LanDevice,
	type LanPresence,
	LanSettings,
	type LanTopology,
	type LanUpdateInput,
	MAX_LAN_DEVICES,
	type Machine,
	type MachineDetail,
	NeoError,
	type WakeState,
} from "@neo/shared";
import type { Db } from "../db/open.js";
import { type ArpRow, parseArp } from "./arp.js";
import { magicPacket } from "./mac.js";
import { lookupName } from "./names.js";
import {
	type PresenceChange,
	type PresenceState,
	stepPresence,
} from "./presence.js";
import { defaultRoute } from "./route.js";
import {
	readHeartbeat,
	readLanSettings,
	readLearningUntil,
	writeHeartbeat,
	writeLanSettings,
	writeLearningUntil,
} from "./settings.js";
import {
	addManual,
	applyChanges,
	closeOpen,
	countDevices,
	getDevice,
	listDevices,
	namesDue,
	openMacs,
	presenceOf,
	prune,
	removeDevice,
	type SeenRow,
	type StoredDevice,
	setAutoName,
	storedMacs,
	updateDevice,
	upsertSeen,
} from "./store.js";
import {
	ipToInt,
	type LanInfo,
	lanOf,
	sweepRefusal,
	sweepTargets,
} from "./subnet.js";

// The LAN device service: finds devices from the kernel's ARP table (after a sweep of UDP datagrams, or passively), keeps who
// is online, names and alerts on new ones, and sends Wake-on-LAN packets. Nothing here needs a capability: it reads
// /proc/net/arp and sends plain UDP. Reads never write; rounds, the owner's edits and shutdown do.

/** The kernel keeps a probing neighbour entry for DELAY (5 s) and then asks 3 times a second: 12 s after the last datagram it is settled. Calibration constant. */
export const ARP_SETTLE_MS = 12_000;
/** The sweep sends at most this many datagrams per second. */
export const SWEEP_PER_SECOND = 50;
const SWEEP_GAP_MS = 1000 / SWEEP_PER_SECOND;
const SWEEP_PORT = 9;
const WOL_PORT = 9;
export const PASSIVE_EVERY_MS = 60_000;
/** Traffic's ARP and neighbour sightings count as "seen" for this long. */
export const TRAFFIC_SEEN_MS = 5 * 60_000;
export const PRUNE_EVERY_MS = 6 * 3_600_000;
export const LEARNING_MS = 24 * 3_600_000;
const NAMES_PER_ROUND = 50;
const NAMES_IN_FLIGHT = 4;
const VM_MACS_MS = 5 * 60_000;
export const WAKE_MIN_GAP_MS = 5_000;
export const WAKE_POLL_MS = 2_000;
export const WAKE_WAIT_MS = 2 * 60_000;
const WAKE_STATE_KEPT_MS = 10 * 60_000;
const PING_MS = 1_500;
const MAX_PENDING = 5_000;
const NEW_ITEMS_MAX = 5;
const PRESENCE_WINDOW_MS = 30 * 86_400_000;
/** Datagram sends in a row that failed before a sweep is given up (the network is down: nobody answered, nobody is gone). */
const SWEEP_MAX_FAILURES = 5;

/** A refusal of the LAN service; the message is for the owner. */
export class LanError extends NeoError {}

export interface LanServiceDeps {
	db: Db;
	host: LanDriver;
	clock: () => number;
	setTimer?: typeof setInterval;
	clearTimer?: typeof clearInterval;
	/** The host resolver's reverse lookup (`dns.promises.reverse`). */
	reverse: (ip: string) => Promise<string[]>;
	/** Traffic's ARP and neighbour sightings; absent when Traffic is not built. */
	netflows?: {
		recentMacs(sinceMs: number): { ip: string; mac: string; at: number }[];
	};
	machines: {
		list(): Machine[];
		get(name: string): Promise<MachineDetail>;
	};
	/** `connectivity/probes.ts` ping; `unavailable` counts as not ok. */
	ping: (ip: string, timeoutMs: number) => Promise<{ ok: boolean }>;
	onError?: (what: string, error: unknown) => void;
}

interface Pending {
	rows: SeenRow[];
	changes: PresenceChange[];
}

interface WakeEntry {
	state: WakeState;
	at: number;
	cancel: (() => void) | null;
}

export class LanService {
	private started = false;
	private stopped = false;
	private passiveTimer: ReturnType<typeof setInterval> | undefined;
	private sweepTimer: ReturnType<typeof setInterval> | undefined;
	private presence = new Map<string, PresenceState>();
	private pending: Pending = { rows: [], changes: [] };
	private route: { iface: string; gateway: string } | null = null;
	private learningUntil: number | null = null;
	private lastPrune = 0;
	private sweeping = false;
	private passiveRunning = false;
	private namesRunning: Promise<void> | null = null;
	private vmMacs = new Map<string, string>();
	private vmMacsAt = Number.NEGATIVE_INFINITY;
	private readonly wakes = new Map<string, WakeEntry>();
	private readonly lastWake = new Map<string, number>();
	private readonly sleepers = new Set<() => void>();

	constructor(private readonly d: LanServiceDeps) {}

	// ---- life cycle ----

	/** Closes what the last run left open, learns, and starts the timers; the first round runs at once. Idempotent. */
	start(): void {
		if (this.started) return;
		this.started = true;
		this.stopped = false;
		const now = this.d.clock();
		this.guard("lan start", () => {
			closeOpen(this.d.db, readHeartbeat(this.d.db) ?? now);
			this.learningUntil = readLearningUntil(this.d.db);
			if (this.learningUntil === null) {
				this.learningUntil = now + LEARNING_MS;
				writeLearningUntil(this.d.db, this.learningUntil, now);
			}
			prune(this.d.db, now);
			this.lastPrune = now;
			for (const device of listDevices(this.d.db))
				this.presence.set(device.mac, {
					online: false,
					misses: 0,
					lastSeen: device.lastSeen ?? 0,
				});
		});
		const every = this.d.setTimer ?? setInterval;
		this.passiveTimer = every(() => {
			void this.passiveRound().catch((e) => this.fail("lan passive round", e));
		}, PASSIVE_EVERY_MS);
		this.passiveTimer.unref?.();
		this.armSweep();
		void this.firstRounds();
	}

	/** Stops the timers and the waits, and writes what is held in memory. Idempotent. */
	stop(): void {
		const clear = this.d.clearTimer ?? clearInterval;
		if (this.passiveTimer) clear(this.passiveTimer);
		if (this.sweepTimer) clear(this.sweepTimer);
		this.passiveTimer = undefined;
		this.sweepTimer = undefined;
		for (const wake of this.wakes.values()) wake.cancel?.();
		for (const wake of [...this.sleepers]) wake();
		if (this.started) {
			this.stopped = true;
			this.guard("lan stop", () => {
				const now = this.d.clock();
				this.flush(this.pending.rows, this.pending.changes, now);
				this.pending = { rows: [], changes: [] };
				writeHeartbeat(this.d.db, now, now);
			});
		}
		this.started = false;
	}

	private async firstRounds(): Promise<void> {
		try {
			await this.passiveRound();
			if (this.sweepOn()) await this.sweepRound();
		} catch (e) {
			this.fail("lan first round", e);
		}
	}

	private guard(what: string, fn: () => void): void {
		try {
			fn();
		} catch (e) {
			this.fail(what, e);
		}
	}

	private fail(what: string, e: unknown): void {
		if (this.stopped && !this.started) return;
		this.d.onError?.(what, e);
	}

	/** Resolves when the name lookups that a round started have ended (tests). */
	async settle(): Promise<void> {
		while (this.namesRunning) await this.namesRunning;
	}

	// ---- the LAN ----

	private async refreshRoute(): Promise<void> {
		try {
			this.route = defaultRoute(await this.d.host.readRoutes());
		} catch {
			this.route = null;
		}
	}

	private lan(): LanInfo | null {
		return lanOf(this.d.host.interfaces(), this.route);
	}

	private sweepOn(): boolean {
		const lan = this.lan();
		return (
			this.settings().sweepMinutes > 0 &&
			lan !== null &&
			sweepRefusal(lan) === null
		);
	}

	lanInfo(): LanTopology["lan"] {
		const lan = this.lan();
		if (!lan)
			return {
				iface: "",
				address: "",
				prefix: 0,
				sweep: "refused",
				refusal: "neod has no LAN interface with an IPv4 address.",
			};
		const refusal = sweepRefusal(lan);
		return {
			iface: lan.iface,
			address: lan.address,
			prefix: lan.prefix,
			sweep: refusal
				? "refused"
				: this.settings().sweepMinutes > 0
					? "on"
					: "off",
			refusal,
		};
	}

	gateway(): LanTopology["gateway"] {
		if (!this.route) return null;
		const ip = this.route.gateway;
		const device = listDevices(this.d.db).find((x) => x.ipv4 === ip);
		return { ip, mac: device?.mac ?? null };
	}

	// ---- settings ----

	settings(): LanSettings {
		return readLanSettings(this.d.db);
	}

	/** Stores the settings and re-arms the sweep timer; a sweep that was off starts at once. */
	/** `before`: what was stored until now, for a caller that wrote the new value itself (a reset, in its transaction). */
	setSettings(next: LanSettings, before = this.settings()): void {
		const value = LanSettings.parse(next);
		writeLanSettings(this.d.db, value, this.d.clock());
		if (!this.started) return;
		this.armSweep();
		if (before.sweepMinutes === 0 && value.sweepMinutes > 0)
			void this.sweepRound().catch((e) => this.fail("lan sweep", e));
	}

	private armSweep(): void {
		const clear = this.d.clearTimer ?? clearInterval;
		if (this.sweepTimer) clear(this.sweepTimer);
		this.sweepTimer = undefined;
		const minutes = this.settings().sweepMinutes;
		if (!this.started || minutes <= 0) return;
		this.sweepTimer = (this.d.setTimer ?? setInterval)(() => {
			void this.sweepRound().catch((e) => this.fail("lan sweep", e));
		}, minutes * 60_000);
		this.sweepTimer.unref?.();
	}

	// ---- rounds ----

	/** Reads the ARP table (and Traffic's sightings) and steps the presence. */
	async passiveRound(extra: SeenRow[] = []): Promise<void> {
		if (this.passiveRunning) return;
		this.passiveRunning = true;
		try {
			await this.refreshRoute();
			await this.refreshVmMacs();
			const rows = await this.readArpRows();
			if (rows === null) return;
			this.applyRound("passive", [...rows, ...extra]);
		} finally {
			this.passiveRunning = false;
		}
	}

	/** One datagram to every address of the LAN at 50 per second, then the ARP table after it has settled. */
	async sweepRound(): Promise<void> {
		if (this.sweeping || this.stopped) return;
		this.sweeping = true;
		try {
			await this.refreshRoute();
			const lan = this.lan();
			if (
				!lan ||
				sweepRefusal(lan) !== null ||
				this.settings().sweepMinutes <= 0
			)
				return;
			let failures = 0;
			for (const to of sweepTargets(lan)) {
				if (this.stopped) return;
				try {
					await this.d.host.sendUdp({
						from: lan.address,
						to,
						port: SWEEP_PORT,
						payload: new Uint8Array(),
						broadcast: false,
					});
					failures = 0;
				} catch (e) {
					// the network is down or refuses us: stopping beats marking everyone offline
					if (++failures >= SWEEP_MAX_FAILURES) throw e;
				}
				await this.sleep(SWEEP_GAP_MS);
			}
			await this.sleep(ARP_SETTLE_MS);
			if (this.stopped) return;
			await this.refreshVmMacs();
			const rows = await this.readArpRows();
			if (rows === null) return;
			this.applyRound("sweep", rows);
		} finally {
			this.sweeping = false;
		}
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			const done = () => {
				clearTimeout(timer);
				this.sleepers.delete(done);
				resolve();
			};
			const timer = setTimeout(done, ms);
			timer.unref?.();
			this.sleepers.add(done);
		});
	}

	/** Complete ARP entries of the LAN interface plus Traffic's sightings of the last 5 minutes; null when the table cannot be read. */
	private async readArpRows(): Promise<SeenRow[] | null> {
		const lan = this.lan();
		if (!lan) return null;
		let arp: ArpRow[];
		try {
			arp = parseArp(await this.d.host.readArp(), lan.iface);
		} catch (e) {
			this.fail("lan arp read", e);
			return null;
		}
		const at = this.d.clock();
		const own = this.d.host.interfaces().map((i) => i.mac.toLowerCase());
		const rows: SeenRow[] = arp
			// The kernel also keeps neighbour entries for senders outside the subnet (a LAN host can forge them); such an address
			// must never become a device address, or neo would send name queries and wake probes to it.
			.filter((r) => r.complete && r.ip !== lan.address && inLan(lan, r.ip))
			.map((r) => ({ mac: r.mac, ipv4: r.ip, at }));
		let traffic: { ip: string; mac: string; at: number }[] = [];
		try {
			traffic = this.d.netflows?.recentMacs(at - TRAFFIC_SEEN_MS) ?? [];
		} catch (e) {
			this.fail("lan traffic macs", e);
		}
		for (const t of traffic) {
			if (own.includes(t.mac)) continue;
			if (t.ip.includes(":")) rows.push({ mac: t.mac, ipv6: [t.ip], at: t.at });
			else if (inLan(lan, t.ip) && t.ip !== lan.address)
				rows.push({ mac: t.mac, ipv4: t.ip, at: t.at });
		}
		return rows;
	}

	private applyRound(kind: "sweep" | "passive", rows: SeenRow[]): void {
		const at = this.d.clock();
		const seen = new Set<string>();
		const merged = new Map<string, SeenRow>();
		for (const row of rows) {
			const mac = row.mac.toLowerCase();
			if (isMulticast(mac)) continue;
			seen.add(mac);
			const before = merged.get(mac);
			merged.set(mac, {
				mac,
				ipv4: row.ipv4 ?? before?.ipv4,
				ipv6: [...(before?.ipv6 ?? []), ...(row.ipv6 ?? [])],
				at: Math.max(row.at, before?.at ?? 0),
			});
		}
		const { next, changes } = stepPresence(
			this.presence,
			{ at, seen, kind },
			this.sweepOn(),
		);
		this.presence = next;
		const written = this.flush([...merged.values()], changes, at);
		if (at - this.lastPrune >= PRUNE_EVERY_MS) {
			this.lastPrune = at;
			this.guard("lan prune", () => prune(this.d.db, at));
		}
		this.trimPresence(written);
		this.namesRunning ??= this.lookupNames().finally(() => {
			this.namesRunning = null;
		});
	}

	/**
	 * Keeps the presence map to the stored devices: a MAC that was refused at the device cap, evicted or pruned is forgotten (it
	 * enters again, with a new interval, when it is seen again). Without a successful write the stored list is not known yet, so
	 * only the hard cap applies (the newest sightings stay).
	 */
	private trimPresence(written: boolean): void {
		if (written) {
			let stored: Set<string>;
			try {
				stored = storedMacs(this.d.db);
			} catch (e) {
				this.fail("lan presence", e);
				return;
			}
			for (const mac of this.presence.keys())
				if (!stored.has(mac)) this.presence.delete(mac);
		}
		if (this.presence.size <= MAX_LAN_DEVICES) return;
		const newest = [...this.presence].sort(
			(a, b) => b[1].lastSeen - a[1].lastSeen,
		);
		this.presence = new Map(newest.slice(0, MAX_LAN_DEVICES));
	}

	/** Writes the sightings, the presence changes and the heartbeat; a database that is busy keeps them for the next round. Whether it was written. */
	private flush(
		rows: SeenRow[],
		changes: PresenceChange[],
		at: number,
	): boolean {
		const all: Pending = {
			rows: [...this.pending.rows, ...rows],
			changes: [...this.pending.changes, ...changes],
		};
		try {
			this.d.db.transaction(() => {
				upsertSeen(this.d.db, all.rows, this.inLearning(at));
				applyChanges(this.d.db, all.changes);
				writeHeartbeat(this.d.db, at, at);
			});
			this.pending = { rows: [], changes: [] };
			return true;
		} catch (e) {
			this.pending = {
				rows: all.rows.slice(-MAX_PENDING),
				changes: all.changes.slice(-MAX_PENDING),
			};
			this.fail("lan write", e);
			return false;
		}
	}

	private inLearning(at: number): boolean {
		return this.learningUntil !== null && at < this.learningUntil;
	}

	// ---- names ----

	private async lookupNames(): Promise<void> {
		let due: { mac: string; ipv4: string }[] = [];
		try {
			const now = this.d.clock();
			const lan = this.lan();
			// defence in depth: a name query only ever goes to an address inside the LAN (an old row may hold another one)
			due = namesDue(
				this.d.db,
				now,
				NAMES_PER_ROUND,
				(x) =>
					this.presence.get(x.mac)?.online === true &&
					!this.vmMacs.has(x.mac) &&
					lan !== null &&
					inLan(lan, x.ipv4),
			);
		} catch (e) {
			this.fail("lan names", e);
			return;
		}
		const queue = [...due];
		const worker = async () => {
			for (let item = queue.shift(); item; item = queue.shift()) {
				if (this.stopped) return;
				try {
					const found = await lookupName(item.ipv4, {
						reverse: this.d.reverse,
						query: (o) => this.d.host.query(o),
					});
					if (this.stopped) return;
					setAutoName(this.d.db, item.mac, found, this.d.clock());
				} catch (e) {
					this.fail("lan name lookup", e);
				}
			}
		};
		await Promise.all(
			Array.from({ length: Math.min(NAMES_IN_FLIGHT, queue.length) }, worker),
		);
	}

	// ---- machines ----

	/** The MACs of neo's machines (cached 5 minutes). */
	private async refreshVmMacs(force = false): Promise<void> {
		const now = this.d.clock();
		if (!force && now - this.vmMacsAt < VM_MACS_MS) return;
		this.vmMacsAt = now;
		const macs = new Map<string, string>();
		try {
			const machines = this.d.machines.list();
			const details = await Promise.all(
				machines.map((m) => this.d.machines.get(m.name).catch(() => null)),
			);
			for (const detail of details)
				for (const nic of detail?.nics ?? [])
					macs.set(nic.mac.toLowerCase(), detail?.name ?? "");
		} catch (e) {
			this.fail("lan machines", e);
			return;
		}
		this.vmMacs = macs;
	}

	// ---- reads ----

	private view(
		row: StoredDevice,
		gatewayIp: string | null,
		mutePrivate: boolean = this.settings().mutePrivate,
	): LanDevice {
		const vm = this.vmMacs.get(row.mac);
		return {
			mac: row.mac,
			name: row.name,
			autoName: row.autoName,
			autoSource: row.autoSource,
			displayName:
				row.name ??
				vm ??
				row.autoName ??
				(row.maker ? `${row.maker} device` : row.mac),
			maker: row.maker,
			kind: row.kind,
			note: row.note,
			pinned: row.pinned,
			manual: row.manual,
			known: row.known,
			isNew:
				!row.known && !row.manual && !vm && !(mutePrivate && row.privateMac),
			privateMac: row.privateMac,
			online: this.presence.get(row.mac)?.online ?? false,
			firstSeen: row.firstSeen,
			lastSeen: row.lastSeen,
			ipv4: row.ipv4,
			ipv6: row.ipv6,
			vm: vm ? { name: vm } : null,
			isGateway: gatewayIp !== null && row.ipv4 === gatewayIp,
			graphX: row.graphX,
			graphY: row.graphY,
		};
	}

	/** Every device, online ones first, then by name. Reads never write. */
	devices(): LanDevice[] {
		const gateway = this.route?.gateway ?? null;
		const mute = this.settings().mutePrivate;
		return listDevices(this.d.db)
			.map((row) => this.view(row, gateway, mute))
			.sort(
				(a, b) =>
					Number(b.online) - Number(a.online) ||
					a.displayName.localeCompare(b.displayName),
			);
	}

	device(mac: string): LanDevice | null {
		const row = getDevice(this.d.db, mac);
		return row ? this.view(row, this.route?.gateway ?? null) : null;
	}

	presenceOf(mac: string): LanPresence {
		const now = this.d.clock();
		return presenceOf(this.d.db, mac, now - PRESENCE_WINDOW_MS, now);
	}

	// ---- the owner's edits ----

	add(input: LanAddInput): LanDevice {
		if (countDevices(this.d.db) >= MAX_LAN_DEVICES)
			throw new LanError(
				"INVALID",
				`The list holds ${MAX_LAN_DEVICES} devices already. Remove one first.`,
			);
		const added = addManual(this.d.db, input, this.d.clock());
		if (!added)
			throw new LanError("CONFLICT", "That device is already in the list.");
		return this.view(added, this.route?.gateway ?? null);
	}

	update(input: LanUpdateInput): LanDevice {
		const row = updateDevice(this.d.db, input);
		if (!row)
			throw new LanError("NOT_FOUND", "That device is not in the list.");
		return this.view(row, this.route?.gateway ?? null);
	}

	remove(mac: string): void {
		const online = this.presence.get(mac)?.online ?? false;
		const result = removeDevice(this.d.db, mac, online);
		if (result === "missing")
			throw new LanError("NOT_FOUND", "That device is not in the list.");
		if (result === "online")
			throw new LanError(
				"CONFLICT",
				"That device is online. It would be found again; remove it when it is offline.",
			);
		this.presence.delete(mac);
		this.wakes.get(mac)?.cancel?.();
		this.wakes.delete(mac);
	}

	// ---- attention ----

	/** New devices after the learning period: one item each, or one summary when there are many. */
	attention(): AttentionItem[] {
		const now = this.d.clock();
		if (this.learningUntil === null || now < this.learningUntil) return [];
		const fresh = this.devices().filter((x) => x.isNew);
		if (fresh.length === 0) return [];
		if (fresh.length > NEW_ITEMS_MAX)
			return [
				{
					id: "lan-new",
					level: "warn",
					title: `${fresh.length} new devices on the LAN`,
					detail: "Open Devices to see them and mark the ones you know.",
					href: "/network/devices?filter=new",
				},
			];
		return fresh.map((x) => ({
			id: `lan-new:${x.mac}`,
			level: "warn" as const,
			title: "New device on the LAN",
			detail: attentionDetail(x),
			href: `/network/devices/${encodeURIComponent(x.mac)}`,
		}));
	}

	// ---- Wake-on-LAN ----

	wakeState(mac: string): WakeState {
		const entry = this.wakes.get(mac);
		if (!entry) return IDLE;
		if (this.d.clock() - entry.at > WAKE_STATE_KEPT_MS) {
			this.wakes.delete(mac);
			return IDLE;
		}
		return entry.state;
	}

	/**
	 * Sends the magic packet to the LAN's broadcast address and waits (up to 2 minutes) for the device to answer. Refused for an
	 * unknown device, a neo machine, a second wake within 5 seconds, and when neo has no LAN address; a device that is online
	 * already is not sent anything.
	 */
	async wake(mac: string): Promise<{ status: "sent" | "alreadyOnline" }> {
		const device = getDevice(this.d.db, mac);
		if (!device)
			throw new LanError("NOT_FOUND", "That device is not in the list.");
		// The slot is taken here, before the first await: concurrent calls for one MAC must not all pass the gap check. A call
		// that ends without a packet on the wire (a refusal, a failed send) gives the slot back, so it does not block a retry.
		const now = this.d.clock();
		const last = this.lastWake.get(mac);
		if (last !== undefined && now - last < WAKE_MIN_GAP_MS)
			throw new LanError(
				"CONFLICT",
				"Wait a few seconds before waking it again.",
			);
		this.lastWake.set(mac, now);
		let lan: LanInfo;
		try {
			await this.refreshVmMacs();
			if (this.vmMacs.has(mac))
				throw new LanError(
					"INVALID",
					"This is a neod machine. Start it in Machines.",
				);
			if (this.presence.get(mac)?.online) {
				this.releaseWake(mac, now);
				return { status: "alreadyOnline" };
			}
			await this.refreshRoute();
			const found = this.lan();
			if (!found)
				throw new LanError(
					"UNAVAILABLE",
					"The LAN has no IPv4 broadcast address.",
				);
			lan = found;
			try {
				await this.d.host.sendUdp({
					from: lan.address,
					to: lan.broadcast,
					port: WOL_PORT,
					payload: magicPacket(mac),
					broadcast: true,
				});
			} catch {
				throw new LanError(
					"UNAVAILABLE",
					"The wake-up packet could not be sent.",
				);
			}
		} catch (e) {
			this.releaseWake(mac, now);
			throw e;
		}
		const sentAt = this.d.clock();
		this.wakes.get(mac)?.cancel?.();
		// no probes to an address outside the LAN (an old row may hold one): treated as a device without an address
		if (!device.ipv4 || !inLan(lan, device.ipv4)) {
			this.wakes.set(mac, {
				state: { state: "sent", sentAt, answeredAfterMs: null },
				at: sentAt,
				cancel: null,
			});
			return { status: "sent" };
		}
		this.watchWake(mac, device.ipv4, lan, sentAt);
		return { status: "sent" };
	}

	/** Gives back the wake slot taken at `at`, unless a later call holds it now. */
	private releaseWake(mac: string, at: number): void {
		if (this.lastWake.get(mac) === at) this.lastWake.delete(mac);
	}

	/** Every 2 seconds: one datagram to the last address and a ping to make the kernel ask, then the ARP table; the device's MAC in it ends the wait. */
	private watchWake(
		mac: string,
		ip: string,
		lan: LanInfo,
		sentAt: number,
	): void {
		let timer: ReturnType<typeof setTimeout> | undefined;
		let done = false;
		const entry: WakeEntry = {
			state: { state: "waiting", sentAt, answeredAfterMs: null },
			at: sentAt,
			cancel: () => {
				done = true;
				clearTimeout(timer);
			},
		};
		this.wakes.set(mac, entry);
		const finish = (
			state: WakeState["state"],
			answeredAfterMs: number | null,
		) => {
			done = true;
			clearTimeout(timer);
			entry.state = { state, sentAt, answeredAfterMs };
			entry.at = this.d.clock();
			entry.cancel = null;
		};
		const check = async (): Promise<void> => {
			if (done) return;
			if (this.d.clock() - sentAt >= WAKE_WAIT_MS)
				return finish("noAnswer", null);
			const answered = await this.probeWake(mac, ip, lan).catch(() => false);
			if (done) return;
			if (answered) {
				const after = this.d.clock() - sentAt;
				finish("awake", after);
				// the round reads the table itself: no sighting is made up here
				await this.passiveRound().catch((e) => this.fail("lan wake round", e));
				return;
			}
			if (this.d.clock() - sentAt >= WAKE_WAIT_MS)
				return finish("noAnswer", null);
			schedule();
		};
		const schedule = () => {
			timer = setTimeout(() => {
				void check();
			}, WAKE_POLL_MS);
			timer.unref?.();
		};
		schedule();
	}

	private async probeWake(
		mac: string,
		ip: string,
		lan: LanInfo,
	): Promise<boolean> {
		// never a datagram or a ping to an address outside the LAN
		if (!inLan(lan, ip)) return false;
		// a datagram makes the kernel ask for the address, so a device that just woke shows up in the table
		void this.d.host
			.sendUdp({
				from: lan.address,
				to: ip,
				port: SWEEP_PORT,
				payload: new Uint8Array(),
				broadcast: false,
			})
			.catch(() => undefined);
		// The ping only prompts the kernel (a reply refreshes the neighbour entry); the table decides. A ping answer alone is not
		// enough: after a lease change another device may hold the old address.
		await this.d.ping(ip, PING_MS).catch(() => undefined);
		return this.d.host
			.readArp()
			.then((text) =>
				parseArp(text, lan.iface).some(
					(r) => r.complete && r.mac === mac && inLan(lan, r.ip),
				),
			)
			.catch(() => false);
	}

	// ---- helpers for the topology ----

	/** The MACs of neo's machines as of the last refresh (the topology and tests use it). */
	async machineMacs(): Promise<Map<string, string>> {
		await this.refreshVmMacs();
		return this.vmMacs;
	}

	/** The MACs with an open interval in the store (tests). */
	openMacs(): string[] {
		return openMacs(this.d.db);
	}
}

const IDLE: WakeState = { state: "idle", sentAt: null, answeredAfterMs: null };

/** `<name> · <maker>`; the maker is left out where the name says it already, and a private address says so instead. */
function attentionDetail(x: LanDevice): string {
	const parts = [x.displayName];
	if (x.maker && !x.displayName.startsWith(x.maker)) parts.push(x.maker);
	else if (!x.maker && x.privateMac) parts.push("private address");
	return parts.join(" · ");
}

/** A host address inside the LAN (not its network or broadcast address). */
function inLan(lan: LanInfo, ip: string): boolean {
	if (!isIPv4(ip)) return false;
	const n = ipToInt(ip);
	return n > ipToInt(lan.network) && n < ipToInt(lan.broadcast);
}

function isMulticast(mac: string): boolean {
	return (
		(Number.parseInt(mac.slice(0, 2), 16) & 1) === 1 ||
		mac === "00:00:00:00:00:00"
	);
}

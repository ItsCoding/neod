import { randomUUID } from "node:crypto";
import type { HelperClient } from "@neo/host";
import {
	type AttentionItem,
	type BoxId,
	type BoxView,
	HelperServiceId,
	NeoError,
	type OpsFacts,
	OpsRestart,
	type OpsServiceId,
	type OpsServiceList,
	type OpsServiceRow,
	type OpsServiceState,
	type OpsServiceView,
	opsServicesOf,
} from "@neo/shared";
import { z } from "zod";
import { mismatchWords } from "../boxes/mismatch.js";
import type { Db } from "../db/open.js";
import type { HostFacts } from "./facts.js";
import { kept } from "./kept.js";
import { type AtRest, type RowState, rowState } from "./service-state.js";
import type { Wanted } from "./wanted.js";

// The services of each computer: their states, read without root, and the restart of one. The restart is asked for here and done by
// the root helper of that computer; whether it worked is read from systemd afterwards, not believed.

const HOUR_MS = 3_600_000;
/** An open page asks every few seconds; so old may an answer be. */
const FRESH_MS = 4000;
const TICK_MS = 60_000;
/** After a restart was asked for, until the service has to run again. */
const BACK_MS = 30_000;
const SLOW_BACK_MS = 60_000;
const SLOW: ReadonlySet<string> = new Set(["tailscaled", "cloudflared", "neo"]);
/** What is seen down once may be on its way up. */
const SURE_MS = 30_000;
/** How long Home says that neod ended by itself. */
const CRASH_SHOWN_MS = 24 * HOUR_MS;

const EFFECTS: Partial<Record<OpsServiceId, string>> = {
	neo: "This page is gone for a few seconds and comes back by itself. Machines and apps keep running.",
	helper:
		"What needs root waits for a second or two. Nothing that runs is stopped.",
	caddy: "All HTTPS names, this page included, are gone for a few seconds.",
	"dns-lan": "Your names do not resolve in the home network for a moment.",
	"dns-ts": "Your names do not resolve on the tailnet for a moment.",
	cloudflared: "What is published to the Internet is gone for a few seconds.",
	tailscaled:
		"Everybody connected through Tailscale is cut off for up to a minute.",
	files: "A copy or an open file in Files is interrupted.",
	drop: "Uploads and downloads that are under way are interrupted.",
	"signin-public": "Sign-ins from outside fail for a moment.",
	memory: "A search in Memory that is under way is interrupted.",
};

export interface ServicesDeps {
	db: Db;
	clock: () => number;
	boxes(): BoxView[];
	facts: HostFacts;
	helper(box: BoxId): Pick<HelperClient, "call">;
	/** Rows of this server whose feature is off. */
	hidden: ReadonlySet<OpsServiceId>;
	/** Whether the feature a service belongs to wants it to run there; null when nobody can say. */
	wanted(box: BoxView, service: OpsServiceId): Wanted;
	/** Whether libvirt answers there. Asked only while systemd says that nothing of it runs or listens. */
	libvirtAnswers(box: BoxId): Promise<boolean>;
	/** Restarts neod through its gate. */
	restartNeod(): Promise<void>;
	/** Null where this server manages no tunnel. */
	restartTunnel: (() => Promise<void>) | null;
	/** Why nothing is restarted there now: the computer itself is on its way down. */
	held(box: BoxId): string | null;
	/** How a restart ended, for the list of who did what: whoever asked for it is in the row of the request. */
	audit(action: string, target: string, detail: object, box: BoxId): void;
	onError(what: string, error: unknown): void;
	/** How often a restart is looked after. */
	pollMs?: number;
}

const Last = z.record(z.string(), OpsRestart);
/** What systemd counted of neod's own restarts, and when neod saw that it had ended by itself. */
const OwnRestarts = z.strictObject({
	bootId: z.string().nullable(),
	restarts: z.number(),
	crashedAt: z.number().nullable(),
});

const roleOf = (box: BoxId) => (box === "local" ? "panel" : "worker");
const keyOf = (box: BoxId, service: OpsServiceId) => `${box}/${service}`;

export class OpsServices {
	private readonly last;
	private readonly own;
	private timer: ReturnType<typeof setInterval> | undefined;
	private stopped = false;
	/** Per unit, when systemd was seen to have restarted it by itself. */
	private readonly counts = new Map<string, { seen: number; at: number[] }>();
	/** Since when a row is not well, by its key. */
	private readonly ill = new Map<
		string,
		{ state: OpsServiceState; since: number }
	>();

	/** The computers where libvirt was asked because nothing of it ran, and whether it answered. */
	private readonly libvirt = new Map<BoxId, boolean>();

	constructor(private readonly d: ServicesDeps) {
		this.last = kept(d.db, d.clock, "ops.restart.last", Last);
		this.own = kept(d.db, d.clock, "ops.neo.nrestarts", OwnRestarts);
	}

	private boxOf(id: BoxId): BoxView {
		const box = this.d.boxes().find((b) => b.id === id);
		if (!box) throw new NeoError("NOT_FOUND", "There is no such box");
		return box;
	}

	private rowsOf(box: BoxId): OpsServiceRow[] {
		return opsServicesOf(roleOf(box)).filter(
			(row) => box !== "local" || !this.d.hidden.has(row.id as OpsServiceId),
		);
	}

	/** Reads the states of a computer and remembers what has to be remembered of them. */
	private async read(box: BoxId): Promise<OpsFacts> {
		const facts = await this.d.facts.read(box);
		const now = this.d.clock();
		for (const unit of facts.units ?? []) {
			if (unit.restarts === null) continue;
			const key = `${box}/${unit.unit}`;
			const count = this.counts.get(key) ?? { seen: unit.restarts, at: [] };
			// the count begins anew when the unit is started by somebody
			const more = unit.restarts - count.seen;
			for (let i = 0; i < Math.min(more, 10); i++) count.at.push(now);
			count.seen = unit.restarts;
			count.at = count.at.filter((at) => now - at < HOUR_MS);
			this.counts.set(key, count);
		}
		await this.askLibvirt(box, facts);
		for (const row of this.rowsOf(box)) {
			const key = keyOf(box, row.id as OpsServiceId);
			const state = this.stateOf(box, row, facts)?.state;
			if (state !== "down" && state !== "degraded") this.ill.delete(key);
			else if (this.ill.get(key)?.state !== state)
				this.ill.set(key, { state, since: now });
		}
		return facts;
	}

	/** libvirtd ends when it is idle and is started by whoever asks: only its silence says that it is down. */
	private async askLibvirt(box: BoxId, facts: OpsFacts): Promise<void> {
		const row = this.rowsOf(box).find((r) => r.id === "libvirt");
		const units = row
			? this.unitsOf(row, facts).filter((unit) => unit.load === "loaded")
			: [];
		if (units.length > 0 && units.every((unit) => unit.active === "inactive"))
			this.libvirt.set(box, await this.d.libvirtAnswers(box));
		else this.libvirt.delete(box);
	}

	/** What it means that a unit of this row does not run. */
	private atRest(
		box: BoxId,
		row: OpsServiceRow,
		facts: OpsFacts,
	): (unit: string) => AtRest {
		const id = row.id as OpsServiceId;
		const view = this.d.boxes().find((b) => b.id === box);
		let wanted = view ? this.d.wanted(view, id) : null;
		if (id === "libvirt") {
			const answers = this.libvirt.get(box);
			if (answers) return () => "healthy";
			if (answers === undefined) wanted = null;
		}
		// it goes down with Docker, and that is said once
		if (
			id === "docker-firewall" &&
			!facts.units?.some(
				(u) => u.unit === "docker.service" && u.active === "active",
			)
		)
			wanted = null;
		const rest = wanted === null ? "unknown" : wanted ? "down" : "off";
		// it ends by itself on a computer without a power button
		return (unit) => (unit === "neo-power.service" ? "healthy" : rest);
	}

	private unitsOf(row: OpsServiceRow, facts: OpsFacts) {
		return (facts.units ?? []).filter((unit) => row.units.includes(unit.unit));
	}

	private stateOf(
		box: BoxId,
		row: OpsServiceRow,
		facts: OpsFacts,
	): RowState | null {
		return rowState(
			this.unitsOf(row, facts),
			facts.at,
			(unit) => this.counts.get(`${box}/${unit}`)?.at.length ?? 0,
			this.atRest(box, row, facts),
		);
	}

	async list(box: BoxId): Promise<OpsServiceList> {
		const target = this.boxOf(box);
		const online = box === "local" || target.link === "online";
		let facts = this.d.facts.known(box);
		let answers = online;
		const busy = this.rowsOf(box).some(
			(row) => this.lastOf(box, row.id as OpsServiceId)?.state === "requested",
		);
		if (
			online &&
			(!facts || busy || this.d.clock() - this.readAt(box) > FRESH_MS)
		)
			try {
				facts = await this.read(box);
				this.readTimes.set(box, this.d.clock());
			} catch {
				answers = false;
			}
		const services: OpsServiceView[] = [];
		for (const row of this.rowsOf(box)) {
			const id = row.id as OpsServiceId;
			if (row.units.length === 0) {
				services.push(this.linkView(target, row));
				continue;
			}
			const known = facts?.units ? this.stateOf(box, row, facts) : null;
			if (facts?.units && !known) continue;
			const last = this.lastOf(box, id);
			const state: OpsServiceState =
				last?.state === "requested"
					? "restarting"
					: answers && known
						? known.state
						: "unknown";
			const units = facts ? this.unitsOf(row, facts) : [];
			const since = units
				.filter((unit) => unit.active === "active")
				.map((unit) => unit.activeSince ?? 0);
			const memory = units.flatMap((unit) => unit.memoryBytes ?? []);
			services.push({
				id,
				label: row.label,
				hint: row.hint,
				state,
				detail: state === known?.state ? known.detail : null,
				since: answers && since.length > 0 ? Math.max(...since) || null : null,
				memoryBytes:
					answers && memory.length > 0
						? memory.reduce((sum, n) => sum + n, 0)
						: null,
				restart: this.canRestart(box, row)
					? {
							effect: EFFECTS[id] ?? "It is gone for a few seconds.",
							blocked: this.blocked(target, row, known),
						}
					: null,
				last,
			});
		}
		return {
			box,
			at: facts ? this.readAt(box) || null : null,
			away: answers
				? null
				: target.link === "mismatch"
					? `${mismatchWords(target)}, so its services are not known.`
					: `${target.name} does not answer, so its services are not known.`,
			startedAt: facts?.startedAt ?? null,
			services,
		};
	}

	/** When the states were read, by the clock of this server. */
	private readonly readTimes = new Map<BoxId, number>();
	private readAt(box: BoxId): number {
		return this.readTimes.get(box) ?? 0;
	}

	private linkView(box: BoxView, row: OpsServiceRow): OpsServiceView {
		const online = box.link === "online";
		return {
			id: row.id as OpsServiceId,
			label: row.label,
			hint: row.hint,
			state: online ? "healthy" : box.link === "mismatch" ? "degraded" : "down",
			detail: online
				? null
				: box.link === "mismatch"
					? "It runs another release of neod."
					: box.reason,
			since: online ? box.since : null,
			memoryBytes: null,
			restart: null,
			last: null,
		};
	}

	private canRestart(box: BoxId, row: OpsServiceRow): boolean {
		if (row.restart === "unit-control")
			return box === "local" && this.d.restartTunnel !== null;
		return row.restart !== null;
	}

	private blocked(
		box: BoxView,
		row: OpsServiceRow,
		known: RowState | null,
	): string | null {
		if (box.id !== "local" && box.link !== "online")
			return `${box.name} does not answer.`;
		const held = this.d.held(box.id);
		if (held) return held;
		if (known?.state === "off")
			return `${row.label} is switched off. It is switched on where it is set up.`;
		return this.lastOf(box.id, row.id as OpsServiceId)?.state === "requested"
			? `${row.label} is restarting already.`
			: null;
	}

	private lastOf(box: BoxId, service: OpsServiceId): OpsRestart | null {
		return this.last.get()?.[keyOf(box, service)] ?? null;
	}
	private put(restart: OpsRestart): void {
		this.last.set({
			...this.last.get(),
			[keyOf(restart.box, restart.service)]: restart,
		});
	}

	/** Asks for the restart. Answers as soon as it is on its way; `result` tells how it went. */
	async restart(box: BoxId, service: OpsServiceId): Promise<OpsRestart> {
		const target = this.boxOf(box);
		const row = this.rowsOf(box).find((r) => r.id === service);
		if (!row || !this.canRestart(box, row))
			throw new NeoError("INVALID", "This service is not restarted from here");
		const facts = this.d.facts.known(box);
		const blocked = this.blocked(
			target,
			row,
			facts ? this.stateOf(box, row, facts) : null,
		);
		if (blocked) throw new NeoError("CONFLICT", blocked);
		const before = this.lastOf(box, service);
		const restart: OpsRestart = {
			id: randomUUID(),
			box,
			service,
			requestedAt: this.d.clock(),
			state: "requested",
			finishedAt: null,
			message: null,
		};
		// kept before it is asked for: neod itself does not live to write it down afterwards
		this.put(restart);
		let from = restart.requestedAt;
		try {
			if (row.restart === "neod") await this.d.restartNeod();
			else if (row.restart === "unit-control") await this.d.restartTunnel?.();
			else {
				const answer = await this.d
					.helper(box)
					.call("service.restart", { service: HelperServiceId.parse(service) });
				from = answer.at;
			}
		} catch (error) {
			const all = this.last.get() ?? {};
			delete all[keyOf(box, service)];
			this.last.set(before ? { ...all, [keyOf(box, service)]: before } : all);
			throw error;
		}
		void this.follow(restart, row, from);
		return restart;
	}

	/** Looks at systemd until the units have a new start, or the time is up. `from`: by the clock of that computer. */
	private async follow(
		restart: OpsRestart,
		row: OpsServiceRow,
		from: number,
	): Promise<void> {
		const { box, service } = restart;
		const until = this.d.clock() + (SLOW.has(service) ? SLOW_BACK_MS : BACK_MS);
		// systemd tells whole seconds
		const second = Math.floor(from / 1000) * 1000;
		const units = row.restartUnits ?? row.units;
		let state: RowState | null = null;
		while (this.d.clock() < until && !this.stopped) {
			await new Promise<void>((done) => {
				setTimeout(done, this.d.pollMs ?? 1000).unref?.();
			});
			// the root helper only starts when it is asked something
			if (service === "helper")
				await this.d
					.helper(box)
					.call("helper.ping", {})
					.catch(() => {});
			const facts = await this.read(box).catch(() => null);
			if (!facts?.units) continue;
			state = this.stateOf(box, row, facts);
			const on = facts.units.filter(
				(unit) => units.includes(unit.unit) && unit.active === "active",
			);
			if (
				state?.state !== "down" &&
				on.length > 0 &&
				on.every((unit) => (unit.activeSince ?? 0) >= second)
			)
				return this.finish(restart, null);
		}
		// neod itself: a new neod finishes it
		if (this.stopped) return;
		this.finish(
			restart,
			state?.state === "down" && state.detail
				? `It did not start again. ${state.detail}`
				: "It was not seen to start again in time.",
		);
	}

	private finish(restart: OpsRestart, message: string | null): void {
		if (this.lastOf(restart.box, restart.service)?.id !== restart.id) return;
		this.put({
			...restart,
			state: message === null ? "done" : "failed",
			finishedAt: this.d.clock(),
			message,
		});
		this.d.audit(
			`ops.service.restart.${message === null ? "done" : "failed"}`,
			restart.service,
			message === null ? {} : { why: message },
			restart.box,
		);
	}

	result(id: string): OpsRestart {
		const found = Object.values(this.last.get() ?? {}).find((r) => r.id === id);
		if (!found) throw new NeoError("NOT_FOUND", "There is no such restart");
		return found;
	}

	/** Once, when neod starts. */
	async start(): Promise<void> {
		this.timer = setInterval(() => void this.tick(), TICK_MS);
		this.timer.unref?.();
		for (const restart of Object.values(this.last.get() ?? {}))
			if (restart.state === "requested")
				// this very process is the answer; of another service nobody watched what became of it
				this.finish(
					restart,
					restart.service === "neo" && restart.box === "local"
						? null
						: "neod was restarted meanwhile, so nobody saw how it went.",
				);
		await this.tick();
		this.lookAtOwn();
	}
	stop(): void {
		this.stopped = true;
		clearInterval(this.timer);
	}

	/** Reads every computer that answers, so that Home knows of a service nobody looks at. */
	async tick(): Promise<void> {
		await Promise.all(
			this.d
				.boxes()
				.filter((box) => box.id === "local" || box.link === "online")
				.map((box) =>
					this.read(box.id).then(
						() => void this.readTimes.set(box.id, this.d.clock()),
						// a box that went away says so itself
						(error) =>
							box.id === "local" &&
							this.d.onError("the services could not be read", error),
					),
				),
		);
	}

	/** Whether systemd had to start neod again because it ended by itself. */
	private lookAtOwn(): void {
		const facts = this.d.facts.known("local");
		const unit = facts?.units?.find((u) => u.unit === "neo.service");
		if (!facts || !unit || unit.restarts === null) return;
		const before = this.own.get();
		const same = before !== null && before.bootId === facts.bootId;
		// the count begins anew with each start that somebody asked for
		const crashed =
			unit.restarts > 0 && (!same || unit.restarts !== before.restarts);
		this.own.set({
			bootId: facts.bootId,
			restarts: unit.restarts,
			crashedAt: crashed ? this.d.clock() : (before?.crashedAt ?? null),
		});
	}

	attention(): AttentionItem[] {
		const now = this.d.clock();
		const items: AttentionItem[] = [];
		for (const box of this.d.boxes()) {
			// its absence, or its way down, is told elsewhere
			if (box.id !== "local" && box.link !== "online") continue;
			if (this.d.held(box.id)) continue;
			const facts = this.d.facts.known(box.id);
			if (!facts?.units) continue;
			for (const row of this.rowsOf(box.id)) {
				const id = row.id as OpsServiceId;
				const ill = this.ill.get(keyOf(box.id, id));
				if (!ill || now - ill.since < SURE_MS) continue;
				if (this.lastOf(box.id, id)?.state === "requested") continue;
				const state = this.stateOf(box.id, row, facts);
				const own = box.id === "local";
				const down = ill.state === "down";
				items.push({
					id: `service-${down ? "down" : "degraded"}:${own ? id : `${box.id}:${id}`}`,
					level: down ? "error" : "warn",
					title: `${row.label} ${down ? "is not running" : "has problems"}${own ? "" : ` on ${box.name}`}`,
					detail: `${state?.detail ?? "It failed."} See Settings > Power & services.`,
					href: own ? "/settings/power" : `/settings/power?box=${box.id}`,
				});
			}
		}
		const own = this.own.get();
		if (own?.crashedAt && now - own.crashedAt < CRASH_SHOWN_MS)
			items.push({
				id: `neo-restarted:${own.crashedAt}`,
				level: "warn",
				title: "neod ended by itself and was started again",
				detail:
					"What ran in it was cut off. Settings > Logs shows what it wrote before that.",
				href: "/settings/logs",
			});
		return items;
	}
}

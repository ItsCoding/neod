import { randomBytes } from "node:crypto";
import {
	type ConnectivitySettings,
	type ConnectivityTarget,
	DEFAULT_QUORUM,
	DEFAULT_TARGETS,
	MAX_TARGETS,
	NeoError,
	TargetInput,
	type TargetValue,
} from "@neo/shared";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { connectivityTarget, setting } from "../db/schema.js";

const SEEDED_KEY = "connectivity.seeded";
const SETTINGS_KEY = "connectivity.settings";

type Row = typeof connectivityTarget.$inferSelect;

const toTarget = (row: Row): ConnectivityTarget => ({
	id: row.id,
	position: row.position,
	name: row.name,
	kind: row.kind,
	group: row.group,
	host: row.host,
	port: row.port,
	url: row.url,
	expectStatus: row.expectStatus,
	query: row.query,
	builtin: row.builtin,
	intervalSec: row.intervalSec,
	timeoutMs: row.timeoutMs,
	threshold: row.threshold,
	enabled: row.enabled,
	isDefault: row.isDefault,
});

const values = (v: TargetValue) => ({
	name: v.name,
	kind: v.kind,
	group: v.group,
	host: v.host,
	port: v.port,
	url: v.url,
	expectStatus: v.expectStatus,
	query: v.query,
	builtin: v.builtin,
	intervalSec: v.intervalSec,
	timeoutMs: v.timeoutMs,
	threshold: v.threshold,
	enabled: v.enabled,
});

/**
 * The owner's list of connectivity targets (at most 30). The defaults of the spec are written once, on the first start of the
 * monitor: a default the owner deletes stays deleted until "Put the defaults back" asks for it.
 */
export class TargetStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
		private readonly newId: () => string = () => randomBytes(6).toString("hex"),
	) {}

	list(): ConnectivityTarget[] {
		return this.db
			.select()
			.from(connectivityTarget)
			.orderBy(
				asc(connectivityTarget.position),
				asc(connectivityTarget.createdAt),
			)
			.all()
			.map(toTarget);
	}

	get(id: string): ConnectivityTarget | undefined {
		const row = this.db
			.select()
			.from(connectivityTarget)
			.where(eq(connectivityTarget.id, id))
			.get();
		return row ? toTarget(row) : undefined;
	}

	private nameTaken(name: string, exceptId?: string): boolean {
		return this.list().some(
			(t) => t.id !== exceptId && t.name.toLowerCase() === name.toLowerCase(),
		);
	}

	/** Writes the defaults on the first start; later starts leave the list alone. Returns whether it wrote. */
	seedOnce(): boolean {
		const seeded = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, SEEDED_KEY))
			.get();
		if (seeded) return false;
		this.db.transaction((tx) => {
			// A database that already has targets (written by hand, restored) is left as it is.
			if (tx.select().from(connectivityTarget).limit(1).all().length === 0)
				this.insertDefaults(tx);
			tx.insert(setting)
				.values({ key: SEEDED_KEY, value: true, updatedAt: this.clock() })
				.onConflictDoNothing()
				.run();
		});
		return true;
	}

	private insertDefaults(db: Pick<Db, "select" | "insert">): number {
		const now = this.clock();
		let added = 0;
		const existing = new Set(
			db
				.select()
				.from(connectivityTarget)
				.all()
				.map((r) => r.id),
		);
		const names = new Set(
			db
				.select()
				.from(connectivityTarget)
				.all()
				.map((r) => r.name.toLowerCase()),
		);
		let position = db.select().from(connectivityTarget).all().length;
		for (const d of DEFAULT_TARGETS) {
			if (existing.has(d.id)) continue;
			if (existing.size + added >= MAX_TARGETS) break;
			const v = TargetInput.parse(d.input);
			// A name the owner gave another target stays theirs: the default comes back with a suffix.
			let name = v.name;
			if (names.has(name.toLowerCase())) name = `${name} (default)`;
			if (names.has(name.toLowerCase())) continue;
			names.add(name.toLowerCase());
			db.insert(connectivityTarget)
				.values({
					id: d.id,
					position,
					...values({ ...v, name }),
					isDefault: true,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			position += 1;
			added += 1;
		}
		return added;
	}

	/** Puts back the defaults that are not in the list (by id). Returns how many came back. */
	resetDefaults(): number {
		return this.db.transaction((tx) => this.insertDefaults(tx));
	}

	create(input: TargetValue): ConnectivityTarget {
		const now = this.clock();
		return this.db.transaction((tx) => {
			const all = tx.select().from(connectivityTarget).all();
			if (all.length >= MAX_TARGETS)
				throw new NeoError(
					"CONFLICT",
					`At most ${MAX_TARGETS} targets can be watched`,
				);
			if (all.some((r) => r.name.toLowerCase() === input.name.toLowerCase()))
				throw new NeoError("CONFLICT", "Another target has that name");
			const id = this.newId();
			const position =
				all.reduce((max, r) => Math.max(max, r.position), -1) + 1;
			tx.insert(connectivityTarget)
				.values({
					id,
					position,
					...values(input),
					isDefault: false,
					createdAt: now,
					updatedAt: now,
				})
				.run();
			const row = tx
				.select()
				.from(connectivityTarget)
				.where(eq(connectivityTarget.id, id))
				.get();
			if (!row) throw new NeoError("INTERNAL", "The target was not saved");
			return toTarget(row);
		});
	}

	update(id: string, input: TargetValue): ConnectivityTarget {
		const current = this.get(id);
		if (!current) throw new NeoError("NOT_FOUND", "No such target");
		if (this.nameTaken(input.name, id))
			throw new NeoError("CONFLICT", "Another target has that name");
		this.db
			.update(connectivityTarget)
			.set({ ...values(input), updatedAt: this.clock() })
			.where(eq(connectivityTarget.id, id))
			.run();
		const next = this.get(id);
		if (!next) throw new NeoError("INTERNAL", "The target was not saved");
		return next;
	}

	remove(id: string): ConnectivityTarget {
		const current = this.get(id);
		if (!current) throw new NeoError("NOT_FOUND", "No such target");
		this.db
			.delete(connectivityTarget)
			.where(eq(connectivityTarget.id, id))
			.run();
		return current;
	}

	settings(): ConnectivitySettings {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, SETTINGS_KEY))
			.get();
		const quorum = (row?.value as { quorum?: unknown } | undefined)?.quorum;
		return {
			quorum:
				typeof quorum === "number" && Number.isInteger(quorum) && quorum >= 1
					? Math.min(quorum, MAX_TARGETS)
					: DEFAULT_QUORUM,
		};
	}

	setSettings(next: ConnectivitySettings): ConnectivitySettings {
		this.db
			.insert(setting)
			.values({ key: SETTINGS_KEY, value: next, updatedAt: this.clock() })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: next, updatedAt: this.clock() },
			})
			.run();
		return this.settings();
	}
}

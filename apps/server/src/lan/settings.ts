import {
	DEFAULT_LAN_SETTINGS,
	LanGraphPositions,
	LanSettings,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const SETTINGS = "lan.settings";
const LEARNING_UNTIL = "lan.learningUntil";
const HEARTBEAT = "lan.heartbeat";
const GRAPH = "lan.graph";

function read(db: Db, key: string): unknown {
	return db.select().from(setting).where(eq(setting.key, key)).get()?.value;
}

function write(db: Db, key: string, value: unknown, now: number): void {
	db.insert(setting)
		.values({ key, value, updatedAt: now })
		.onConflictDoUpdate({ target: setting.key, set: { value, updatedAt: now } })
		.run();
}

/** The stored settings over the defaults; anything stored that no longer validates falls back to them. */
export function readLanSettings(db: Db): LanSettings {
	const stored = LanSettings.safeParse(read(db, SETTINGS));
	return stored.success ? stored.data : { ...DEFAULT_LAN_SETTINGS };
}

export function writeLanSettings(db: Db, next: LanSettings, now: number): void {
	write(db, SETTINGS, LanSettings.parse(next), now);
}

const epoch = (value: unknown): number | null =>
	typeof value === "number" && Number.isFinite(value) ? value : null;

/** The end of the learning period (ms), or null before the first start. */
export function readLearningUntil(db: Db): number | null {
	return epoch(read(db, LEARNING_UNTIL));
}

export function writeLearningUntil(db: Db, at: number, now: number): void {
	write(db, LEARNING_UNTIL, at, now);
}

/** The time of the last round or shutdown write, or null: an interval open at the next start is closed there. */
export function readHeartbeat(db: Db): number | null {
	return epoch(read(db, HEARTBEAT));
}

export function writeHeartbeat(db: Db, at: number, now: number): void {
	write(db, HEARTBEAT, at, now);
}

/** Positions of the graph nodes that are not devices. */
export function readGraph(db: Db): LanGraphPositions {
	const stored = LanGraphPositions.safeParse(read(db, GRAPH));
	return stored.success ? stored.data : {};
}

export function writeGraph(
	db: Db,
	positions: LanGraphPositions,
	now: number,
): void {
	write(db, GRAPH, LanGraphPositions.parse(positions), now);
}

export function clearGraph(db: Db): void {
	db.delete(setting).where(eq(setting.key, GRAPH)).run();
}

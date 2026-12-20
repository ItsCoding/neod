import {
	TakeoutAuditSummary,
	TakeoutErrorCode,
	TakeoutLastImport,
	TakeoutSettings,
	TakeoutSurveyCounts,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { setting } from "../../db/schema.js";
import type { TrustedImage } from "../worker-image.js";

// What neo remembers of the Google Photos import: where the Takeout and its copy are, and counts of the last survey and import.
// Two `setting` rows, no new table. Names from the owner's folder are never kept here (they stay in the job's result and the
// panel's survey file); no secret is stored in M1.

const STATE_KEY = "backups.takeout";
const IMAGE_KEY = "backups.takeout.image";

const Trusted = z.object({
	tag: z.string().regex(/^[0-9a-f]{12}$/),
	id: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

const State = z.object({
	settings: TakeoutSettings.nullable(),
	survey: TakeoutSurveyCounts.nullable(),
	lastImport: TakeoutLastImport.nullable(),
	/** What the audit left; absent in a state kept by the release before the audit. */
	audit: TakeoutAuditSummary.nullable().default(null),
	/** The last run that began a report and ended without one: when and why (cleared by the next report). */
	auditFailed: z
		.strictObject({
			at: z.number().int().nonnegative(),
			detail: z.string().max(400),
		})
		.nullable()
		.default(null),
	/** When a repair was last applied (set by the repair, M3); null before the first. */
	appliedAt: z.number().int().nonnegative().nullable().default(null),
	/** Immich has not shown the repaired dates of `count` photos yet, since when (cleared when it has, or the repair is undone). */
	repairPending: z
		.strictObject({
			count: z.number().int().positive(),
			since: z.number().int().nonnegative(),
		})
		.nullable()
		.default(null),
});
export type TakeoutState = z.infer<typeof State>;

const NEW_STATE: TakeoutState = {
	settings: null,
	survey: null,
	lastImport: null,
	audit: null,
	auditFailed: null,
	appliedAt: null,
	repairPending: null,
};

/** An error code of another release (a rollback) is read as `internal`, so that the rest of the state is not thrown away. */
function knownCodes(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(knownCodes);
	if (typeof value !== "object" || value === null) return value;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value))
		out[key] =
			key === "code" &&
			typeof item === "string" &&
			!TakeoutErrorCode.safeParse(item).success
				? "internal"
				: knownCodes(item);
	return out;
}

export class TakeoutStore {
	constructor(
		private readonly db: Db,
		private readonly clock: () => number,
	) {}

	private row(key: string): unknown {
		return this.db.select().from(setting).where(eq(setting.key, key)).get()
			?.value;
	}

	private write(key: string, value: unknown): void {
		const now = this.clock();
		this.db
			.insert(setting)
			.values({ key, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	state(): TakeoutState {
		const parsed = State.safeParse(knownCodes(this.row(STATE_KEY)));
		return parsed.success ? parsed.data : { ...NEW_STATE };
	}

	settings(): TakeoutSettings | null {
		return this.state().settings;
	}

	patch(patch: Partial<TakeoutState>): void {
		this.write(STATE_KEY, { ...this.state(), ...patch });
	}

	/** The archive's marker id, once the first import made it. */
	setArchiveId(id: string): void {
		const { settings } = this.state();
		if (settings && settings.archiveId !== id)
			this.patch({ settings: { ...settings, archiveId: id } });
	}

	/** The worker image neo built (or the installer did), by ID: the tag alone is not trusted. */
	trustedImage(): TrustedImage | null {
		const parsed = Trusted.safeParse(this.row(IMAGE_KEY));
		return parsed.success ? parsed.data : null;
	}

	trustImage(image: TrustedImage): void {
		this.write(IMAGE_KEY, image);
	}

	/** Forgets the folders and what was counted (the copied files stay). */
	reset(): void {
		this.write(STATE_KEY, NEW_STATE);
	}
}

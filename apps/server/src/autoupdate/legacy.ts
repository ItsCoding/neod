import {
	DEFAULT_IMAGE_POLICY,
	ImagePolicy,
	type ImageUpdateMode,
	type Stack,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting, stackImagePolicy } from "../db/schema.js";
import type { AutoUpdateStore, ItemRow } from "./store.js";

// The one-time move of the old settings (spec 3.1): the image update policy (the default mode, the window and the stacks'
// own modes) and the "automatic security updates" switch become auto-update items. The old rows stay where they are.
//
// Two markers: `autoUpdate.legacyPolicy` after the policy part, and `autoUpdate.legacyMigrated` after the security switch.
// A failure of the switch (the helper is away) is tried again at the next start without moving the stacks again, which
// would overwrite what the owner changed meanwhile.

const MARKER = "autoUpdate.legacyMigrated";
const POLICY_MARKER = "autoUpdate.legacyPolicy";
const POLICY_KEY = "imageUpdatePolicy";
const DEFAULTS_KEY = "autoUpdate.defaults";

export interface LegacyDeps {
	db: Db;
	store: AutoUpdateStore;
	clock: () => number;
	/** The stacks, or null when the source is not there (Docker is off): the policy part is then left for a later start. */
	stacks(): Promise<Stack[] | null>;
	securityEnabled(): Promise<boolean>;
	/**
	 * Whether the host item can really update (its pipeline exists). Without it the switch stays on: turning it off would
	 * leave the host without automatic security updates.
	 */
	hostAutoSupported(): boolean;
	/** Turns the switch off (`AptService.setSecurityUpdates(null, false)`) and returns when that run has ended; it throws when it did not work. */
	turnSecurityOff(): Promise<void>;
	audit(action: string, target: string): void;
}

const clamp = (n: number, lo: number, hi: number): number =>
	Math.min(hi, Math.max(lo, n));

const markerOf = (d: Pick<LegacyDeps, "db">, key: string) =>
	d.db.select().from(setting).where(eq(setting.key, key)).get();

/** The auto-update choices at one moment: what differs from them later, the owner chose meanwhile. */
export interface Choices {
	defaults: string;
	items: Map<string, string>;
}

export function choicesOf(d: Pick<LegacyDeps, "db" | "store">): Choices {
	return {
		defaults: JSON.stringify(markerOf(d, DEFAULTS_KEY) ?? null),
		items: new Map(
			d.store
				.items()
				.map((i) => [`${i.kind}:${i.ref}`, JSON.stringify(i.overrides)]),
		),
	};
}

function mark(d: LegacyDeps, key: string, notes: string[]): void {
	const value = { at: d.clock(), notes };
	d.db
		.insert(setting)
		.values({ key, value, updatedAt: d.clock() })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value, updatedAt: d.clock() },
		})
		.run();
}

/**
 * Runs once. A marker is written only after its part worked, so a failure is tried again at the next start. Returns
 * `migrated: true` when this call finished the migration.
 *
 * It waits for Docker and the helper, and the panel answers meanwhile: what was chosen since `before` is left.
 */
export async function migrateLegacy(
	d: LegacyDeps,
	before: Choices = choicesOf(d),
): Promise<{ migrated: boolean; notes: string[] }> {
	if (markerOf(d, MARKER)) return { migrated: false, notes: [] };
	const notes: string[] = [];
	const changed = (i: ItemRow) =>
		JSON.stringify(i.overrides) !==
		(before.items.get(`${i.kind}:${i.ref}`) ?? "{}");

	// ---- the image update policy ----
	// The stack source is not there (Docker is off at this start): the old modes would be lost for good, so nothing of the
	// policy part is written, not even its marker, and the next start tries again.
	const stacks = markerOf(d, POLICY_MARKER) ? [] : await d.stacks();
	if (stacks !== null && !markerOf(d, POLICY_MARKER)) {
		const stored = markerOf(d, POLICY_KEY);
		const parsed = ImagePolicy.safeParse(stored?.value);
		const policy = parsed.success ? parsed.data : DEFAULT_IMAGE_POLICY;
		const own = new Map(
			d.db
				.select()
				.from(stackImagePolicy)
				.all()
				.map((r) => [r.stackId, r.mode as ImageUpdateMode]),
		);
		for (const stack of stacks) {
			let mode = own.get(stack.id) ?? policy.mode;
			// a git stack was never redeployed by the old policy: its `auto` was `notify`
			if (stack.source === "git" && mode === "auto") mode = "notify";
			if (mode === "notify") continue;
			const item = d.store.upsertItem("stack", stack.id, stack.name);
			if (changed(item) && item.overrides.mode !== undefined) continue;
			d.store.setOverrides(item.id, { ...item.overrides, mode });
			d.audit(`autoupdate.legacy stack-mode ${mode}`, stack.name);
			notes.push(
				mode === "auto"
					? `${stack.name}: auto (backed up before every update; it waits for your attention while Docker backups are not set up)`
					: `${stack.name}: ${mode}`,
			);
		}
		if (parsed.success && choicesOf(d).defaults === before.defaults) {
			// The old policy ran daily inside its window.
			d.store.setDefaults({
				...d.store.defaults(),
				schedule: { everyDays: 1, at: policy.window.start },
				windowMinutes: clamp(policy.window.minutes, 30, 360),
			});
			d.audit("autoupdate.legacy window", "defaults");
			notes.push(
				`window ${policy.window.start} for ${policy.window.minutes} minutes`,
			);
		}
		mark(d, POLICY_MARKER, notes);
	}

	// ---- the security switch ----
	if (await d.securityEnabled()) {
		if (!d.hostAutoSupported()) return { migrated: false, notes };
		const host = d.store.upsertItem("host", "host", "Host");
		const old = {
			mode: "auto" as const,
			hostScope: "security" as const,
			// The old switch (unattended-upgrades) ran every day; the default schedule is every 7 days. The host keeps its daily
			// cadence at the time the defaults have now (04:00, or the start of the old image window).
			schedule: host.overrides.schedule ?? {
				everyDays: 1,
				at: d.store.defaults().schedule.at,
			},
		};
		d.store.setOverrides(
			host.id,
			changed(host)
				? { ...old, ...host.overrides }
				: { ...host.overrides, ...old },
		);
		// A failure here leaves the marker unwritten; the item is already right, so the next start only repeats the switch.
		await d.turnSecurityOff();
		d.audit("autoupdate.legacy security-switch", "host");
		notes.push(
			"automatic security updates: now the host item (security scope, daily as before)",
		);
	}
	// The policy part is still to do: the migration is not finished (the security switch above is done and stays done).
	if (stacks === null) return { migrated: false, notes };
	mark(d, MARKER, notes);
	return { migrated: true, notes };
}

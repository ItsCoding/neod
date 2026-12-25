import { DEFAULT_VSCODE_SETTINGS, VsCodeSettings } from "@neo/shared";
import { eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";

const KEY = "vscode";

/** The stored settings over the defaults; anything stored that no longer validates falls back to the defaults. */
export function readVsCodeSettings(db: Db): VsCodeSettings {
	const row = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const stored = VsCodeSettings.partial().safeParse(row?.value);
	return VsCodeSettings.parse({
		...DEFAULT_VSCODE_SETTINGS,
		...(stored.success ? stored.data : {}),
	});
}

export function writeVsCodeSettings(
	db: Db,
	patch: Partial<VsCodeSettings>,
	now: number,
): VsCodeSettings {
	const next = VsCodeSettings.parse({ ...readVsCodeSettings(db), ...patch });
	db.insert(setting)
		.values({ key: KEY, value: next, updatedAt: now })
		.onConflictDoUpdate({
			target: setting.key,
			set: { value: next, updatedAt: now },
		})
		.run();
	return next;
}

/**
 * A Desktop window that shows the VS Code app holds a lease on its server and renews it every
 * `VSCODE.WINDOW_HEARTBEAT_SEC`; a window that is not heard from for this long (browser closed, computer asleep) no
 * longer counts as open.
 */
export const WINDOW_LEASE_TTL_MS = 3 * 60_000;

/**
 * A server that had a window, and has none now, is stopped once this long has passed since the last window went away
 * (closed, or its lease lapsed) and nobody has used the editor in that time either (a tab opened by "Open in new tab"
 * keeps it running). Separate from, and usually shorter than, the idle time of Settings > Terminal & Claude Code.
 */
export const NO_WINDOW_STOP_MS = 10 * 60_000;

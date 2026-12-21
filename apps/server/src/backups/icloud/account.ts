import {
	ICLOUD_ITEM_ID,
	type ICloudAccountConfig,
	ICloudErrorCode,
	ICloudLastRun,
	ICloudLastRunView,
	ICloudSettings,
	ICloudSummary,
	ICloudTestResult,
	resolveICloudSettings,
	storedICloudSettings,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../db/open.js";
import { backupRun, setting } from "../../db/schema.js";
import type { SecretStore } from "../../secrets/store.js";
import { ItemStore } from "../items/store.js";
import type { TrustedImage } from "./image.js";

// The one iCloud account: its settings are the row of the backup item, what neo learned about it is a setting row, and
// everything secret is in neo's secret store (sealed with the data key, and in neo's own backup with the database).
// The server and the job processes use the same class over the same database.

const PASSWORD = "icloud/password";
/** pyicloud's cookie and token files: `{ "<file name>": "<base64>" }`. */
const SESSION = "icloud/session";
const IMMICH_KEY = "icloud/immich-key";
const STATE_KEY = "backups.icloud.account";
const IMAGE_KEY = "backups.icloud.image";
// What this release adds is kept under keys of its own, which the release before it never reads: it parses the item's config and
// the account state strictly, so a new field inside either would make iCloud look disconnected or empty after a rollback. Both are
// read tolerantly here: absent, from an older or a later release, or not in this shape means the default (the heads-up on, nothing
// saved).
const NOTIFY_KEY = "backups.icloud.notify";
const SAVED_KEY = "backups.icloud.saved";
const Saved = z.object({
	/** The `at` of the run this belongs to: a summary of another run is not shown. */
	at: z.number(),
	durationMs: ICloudLastRunView.shape.durationMs.catch(undefined),
	summary: ICloudSummary.optional().catch(undefined),
});
export type ICloudSaved = Omit<z.infer<typeof Saved>, "at">;
const Trusted = z.object({
	tag: z.string().regex(/^[0-9a-f]{12}$/),
	id: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});

const State = z.object({
	/** The folder holds the archive's marker: a run that does not find it there stops instead of starting again. */
	initialised: z.boolean(),
	/** The same for each folder of an account with a folder for Drive and one for Photos (`initialised` is then unused). */
	parts: z
		.object({ drive: z.boolean().optional(), photos: z.boolean().optional() })
		.optional(),
	/** Set by a real sign-in failure; the schedule waits until the owner signs in. */
	signIn: z.object({ code: z.string(), at: z.number() }).nullable(),
	lastTest: ICloudTestResult.nullable(),
	lastRun: ICloudLastRun.nullable(),
});
export type ICloudState = z.infer<typeof State>;

/**
 * What is stored may come from another release (a rollback, or an update after one): an error code this release does not know
 * is read as `internal`, so that the rest of the state (the last run, the last test, the paused sign-in) is not thrown away.
 */
export function knownCodes(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(knownCodes);
	if (typeof value !== "object" || value === null) return value;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value))
		out[key] =
			(key === "code" || key === "reason") &&
			typeof item === "string" &&
			!ICloudErrorCode.safeParse(item).success
				? "internal"
				: knownCodes(item);
	return out;
}

const NEW_STATE: ICloudState = {
	initialised: false,
	signIn: null,
	lastTest: null,
	lastRun: null,
};

export type SessionFiles = Record<string, string>;
const SessionFiles = z.record(z.string().regex(/^[^/\\]{1,200}$/), z.string());

export class ICloudAccount {
	readonly store: ItemStore;

	constructor(
		private readonly db: Db,
		private readonly secrets: SecretStore,
		private readonly clock: () => number,
	) {
		this.store = new ItemStore(db);
	}

	get secretsAvailable(): boolean {
		return this.secrets.available;
	}

	/** The account as it is: one legacy folder, or a folder for each part. Null when none is connected (or the row makes no sense). */
	settings(): ICloudAccountConfig | null {
		const row = this.store.get(ICLOUD_ITEM_ID);
		const parsed = ICloudSettings.safeParse(row?.config);
		return parsed.success ? resolveICloudSettings(parsed.data) : null;
	}

	private rawState(): unknown {
		return this.db
			.select()
			.from(setting)
			.where(eq(setting.key, STATE_KEY))
			.get()?.value;
	}

	state(): ICloudState {
		const parsed = State.safeParse(knownCodes(this.rawState()));
		return parsed.success ? parsed.data : { ...NEW_STATE };
	}

	/** Whether the folder of a part holds the archive's marker (the legacy folder: no `part`). */
	initialised(part?: "drive" | "photos"): boolean {
		const state = this.state();
		return part === undefined
			? state.initialised
			: (state.parts?.[part] ?? false);
	}

	/** The worker found or made the marker of a folder. */
	markInitialised(part?: "drive" | "photos"): void {
		if (part === undefined) this.patch({ initialised: true });
		else this.patch({ parts: { ...this.state().parts, [part]: true } });
	}

	patch(patch: Partial<ICloudState>): void {
		// a run that ends after the account was removed leaves nothing behind
		if (!this.store.get(ICLOUD_ITEM_ID)) return;
		// What is not patched is kept as it was written, also a code of a newer release that this one reads as "internal": a
		// rollback and a later update do not lose what the newer release knew.
		const raw = this.rawState();
		const value = {
			...(State.safeParse(knownCodes(raw)).success &&
			typeof raw === "object" &&
			raw !== null
				? raw
				: NEW_STATE),
			...patch,
		};
		const now = this.clock();
		this.db
			.insert(setting)
			.values({ key: STATE_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	/** Whether a scheduled run is announced by a push message. On unless the owner turned it off. */
	notifyBefore(): boolean {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, NOTIFY_KEY))
			.get();
		const value = row?.value as { notifyBefore?: unknown } | null | undefined;
		return !(
			typeof value === "object" &&
			value !== null &&
			value.notifyBefore === false
		);
	}

	setNotifyBefore(on: boolean): void {
		const now = this.clock();
		const value = { notifyBefore: on };
		this.db
			.insert(setting)
			.values({ key: NOTIFY_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	/** How long the copy took and what the archive held after the run that ended at `at`; nothing for any other run. */
	saved(at: number): ICloudSaved {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, SAVED_KEY))
			.get();
		const parsed = Saved.safeParse(row?.value);
		if (!parsed.success || parsed.data.at !== at) return {};
		const { at: _at, ...rest } = parsed.data;
		return Object.fromEntries(
			Object.entries(rest).filter(([, v]) => v !== undefined),
		) as ICloudSaved;
	}

	saveSaved(at: number, saved: ICloudSaved): void {
		if (!this.store.get(ICLOUD_ITEM_ID)) return;
		const now = this.clock();
		const value = { at, ...saved };
		this.db
			.insert(setting)
			.values({ key: SAVED_KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
	}

	/** The worker image neo built (or the installer did), by ID: the tag alone is not trusted. Not tied to the account. */
	trustedImage(): TrustedImage | null {
		const row = this.db
			.select()
			.from(setting)
			.where(eq(setting.key, IMAGE_KEY))
			.get();
		const parsed = Trusted.safeParse(row?.value);
		return parsed.success ? parsed.data : null;
	}

	trustImage(image: TrustedImage): void {
		const now = this.clock();
		this.db
			.insert(setting)
			.values({ key: IMAGE_KEY, value: image, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value: image, updatedAt: now },
			})
			.run();
	}

	needsSignIn(code: ICloudErrorCode): void {
		this.patch({ signIn: { code, at: this.clock() } });
	}

	create(
		settings: ICloudAccountConfig,
		password: string,
		immichKey: string,
		notifyBefore = true,
	): void {
		this.secrets.put(PASSWORD, password);
		this.secrets.delete(SESSION);
		if (immichKey) this.secrets.put(IMMICH_KEY, immichKey);
		else this.secrets.delete(IMMICH_KEY);
		this.db.delete(setting).where(eq(setting.key, STATE_KEY)).run();
		this.db.delete(setting).where(eq(setting.key, SAVED_KEY)).run();
		this.setNotifyBefore(notifyBefore);
		this.store.insert({
			id: ICLOUD_ITEM_ID,
			kind: "icloud",
			name: "iCloud",
			config: storedICloudSettings(settings),
			now: this.clock(),
		});
	}

	/** `immichKey` empty keeps the stored one. */
	save(settings: ICloudAccountConfig, immichKey: string): void {
		if (settings.immich === null) this.secrets.delete(IMMICH_KEY);
		else if (immichKey) this.secrets.put(IMMICH_KEY, immichKey);
		this.store.update(
			ICLOUD_ITEM_ID,
			{ config: storedICloudSettings(settings) },
			this.clock(),
		);
	}

	/** A new password starts over: the old session and what was said about it do not count. */
	setPassword(password: string): void {
		this.secrets.put(PASSWORD, password);
		this.secrets.delete(SESSION);
		this.patch({ signIn: null, lastTest: null });
	}

	/** Never reads a secret, so it also works when the key changed and nothing can be opened any more. */
	remove(): void {
		for (const name of [PASSWORD, SESSION, IMMICH_KEY])
			this.secrets.delete(name);
		for (const key of [STATE_KEY, SAVED_KEY, NOTIFY_KEY])
			this.db.delete(setting).where(eq(setting.key, key)).run();
		this.db.delete(backupRun).where(eq(backupRun.itemId, ICLOUD_ITEM_ID)).run();
		this.store.remove(ICLOUD_ITEM_ID);
	}

	private open(name: string): string | null {
		try {
			return this.secrets.get(name)?.reveal() ?? null;
		} catch {
			return null;
		}
	}

	password(): string | null {
		return this.open(PASSWORD);
	}

	immichKey(): string | null {
		return this.open(IMMICH_KEY);
	}

	/** Empty when there is none or it cannot be read: the next sign-in makes a new one. */
	session(): SessionFiles {
		try {
			return SessionFiles.parse(JSON.parse(this.open(SESSION) ?? "{}"));
		} catch {
			return {};
		}
	}

	saveSession(files: SessionFiles): void {
		if (Object.keys(files).length > 0 && this.store.get(ICLOUD_ITEM_ID))
			this.secrets.put(SESSION, JSON.stringify(SessionFiles.parse(files)));
	}
}

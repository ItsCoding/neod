import {
	APP_IDS,
	APP_LABELS,
	type AppId,
	IDLE_MINUTES_MAX,
	IDLE_MINUTES_MIN,
	LEVELS,
	type Level,
	lockedOutMessage,
	MAX_HOURS_MAX,
	MAX_HOURS_MIN,
	NETWORK_TEXT,
	NEW_DEVICES,
	NeoError,
	type NewDevices,
	type Policy,
	PRESET,
	type Reason,
	refusalMessage,
	SIGNIN_DEFAULTS,
	type SignInRule,
	type SignInRules,
} from "@neo/shared";
import { eq } from "drizzle-orm";
import { writeAudit } from "../auth/audit.js";
import type { Db } from "../db/open.js";
import { setting } from "../db/schema.js";
import { MAX_EXTRA_LAN, NETWORKS, type Network, parseCidr } from "./network.js";

export type { Network } from "./network.js";
// The apps, levels, preset and sentences are shared with the web (`@neo/shared` access.ts); the rest of the policy is the server's.
export {
	APP_IDS,
	APP_LABELS,
	type AppId,
	LEVELS,
	type Level,
	NETWORK_TEXT,
	type Policy,
	PRESET,
	type Reason,
	refusalMessage,
	SIGNIN_DEFAULTS,
	type SignInRule,
	type SignInRules,
};

/** What a call does: looking, a change, or a read that takes full access (`reads.ts`). */
export type Kind = "view" | "change" | "full";

/**
 * Whether a call of this kind may run. A level that is none of `hidden | view | full` (it cannot be stored, see `upgradePolicy`)
 * refuses everything.
 */
export function decide(input: {
	level: Level;
	kind: Kind;
}): { ok: true } | { ok: false; reason: Reason } {
	const { level, kind } = input;
	if (level === "full") return { ok: true };
	if (level === "view")
		return kind === "view"
			? { ok: true }
			: { ok: false, reason: kind === "full" ? "full" : "view" };
	return { ok: false, reason: "hidden" };
}

// A range this short would make most of the Internet "the LAN".
const MIN_PREFIX = { ipv4: 8, ipv6: 32 } as const;

const isLevel = (value: unknown): value is Level =>
	typeof value === "string" && (LEVELS as readonly string[]).includes(value);

const isNewDevices = (value: unknown): value is NewDevices =>
	typeof value === "string" &&
	(NEW_DEVICES as readonly string[]).includes(value);

const isIdleMinutes = (value: unknown): value is number | null =>
	value === null ||
	(typeof value === "number" &&
		Number.isInteger(value) &&
		value >= IDLE_MINUTES_MIN &&
		value <= IDLE_MINUTES_MAX);

const isMaxHours = (value: unknown): value is number =>
	typeof value === "number" &&
	Number.isInteger(value) &&
	value >= MAX_HOURS_MIN &&
	value <= MAX_HOURS_MAX;

/**
 * The LAN always signs in, always takes new devices and never takes passkeys only (it is where a lost-out owner gets back in;
 * only the account-wide passwordless setting switches its password off).
 */
const lanLocksHold = (network: Network, rule: SignInRule): boolean =>
	network !== "lan" ||
	(rule.allowed && rule.newDevices !== "none" && !rule.passkeyOnly);

/** The sign-in rules of a save: every network, every field, in range, LAN locks held; else null. Unknown keys are dropped. */
function validateSignIn(raw: unknown): SignInRules | null {
	if (typeof raw !== "object" || raw === null) return null;
	const out = {} as SignInRules;
	for (const network of NETWORKS) {
		const rule = (raw as Record<string, unknown>)[network];
		if (typeof rule !== "object" || rule === null) return null;
		const { allowed, newDevices, idleMinutes, maxHours, passkeyOnly } =
			rule as Record<string, unknown>;
		if (typeof allowed !== "boolean") return null;
		if (!isNewDevices(newDevices)) return null;
		if (!isIdleMinutes(idleMinutes)) return null;
		if (!isMaxHours(maxHours)) return null;
		if (typeof passkeyOnly !== "boolean") return null;
		const checked: SignInRule = {
			allowed,
			newDevices,
			idleMinutes,
			maxHours,
			passkeyOnly,
		};
		if (!lanLocksHold(network, checked)) return null;
		out[network] = checked;
	}
	return out;
}

/**
 * The sign-in rules of what is stored: a network or a field that is absent or invalid reads as its default, so one bad field
 * never loosens another (fail to the stricter defaults of the spec, never to "off the rules").
 */
function readSignIn(raw: unknown): SignInRules {
	const stored =
		typeof raw === "object" && raw !== null
			? (raw as Record<string, unknown>)
			: {};
	const out = {} as SignInRules;
	for (const network of NETWORKS) {
		const base = SIGNIN_DEFAULTS[network];
		const rule = stored[network];
		const r =
			typeof rule === "object" && rule !== null
				? (rule as Record<string, unknown>)
				: {};
		const lan = network === "lan";
		out[network] = {
			allowed: lan
				? true
				: typeof r.allowed === "boolean"
					? r.allowed
					: base.allowed,
			newDevices:
				isNewDevices(r.newDevices) && !(lan && r.newDevices === "none")
					? r.newDevices
					: base.newDevices,
			idleMinutes: isIdleMinutes(r.idleMinutes)
				? r.idleMinutes
				: base.idleMinutes,
			maxHours: isMaxHours(r.maxHours) ? r.maxHours : base.maxHours,
			// A missing or non-boolean value reads false, and the LAN never takes passkeys only.
			passkeyOnly: !lan && r.passkeyOnly === true,
		};
	}
	return out;
}

/** A policy read from outside (the page's save, the store). Every app and network must be there; unknown keys are dropped. */
export function validatePolicy(raw: unknown): Policy | null {
	if (typeof raw !== "object" || raw === null) return null;
	const { levels, extraLan, signin } = raw as {
		levels?: unknown;
		extraLan?: unknown;
		signin?: unknown;
	};
	if (typeof levels !== "object" || levels === null) return null;
	const out = {} as Policy["levels"];
	for (const app of APP_IDS) {
		const cells = (levels as Record<string, unknown>)[app];
		if (typeof cells !== "object" || cells === null) return null;
		const cell = {} as Record<Network, Level>;
		for (const network of NETWORKS) {
			const level = (cells as Record<string, unknown>)[network];
			if (!isLevel(level)) return null;
			cell[network] = level;
		}
		out[app] = cell;
	}
	if (out.settings.lan !== "full") return null;
	if (!Array.isArray(extraLan) || extraLan.length > MAX_EXTRA_LAN) return null;
	const ranges: string[] = [];
	for (const range of extraLan) {
		if (typeof range !== "string") return null;
		const parsed = parseCidr(range.trim());
		if (!parsed || parsed.prefix < MIN_PREFIX[parsed.family]) return null;
		ranges.push(range.trim());
	}
	const rules = validateSignIn(signin);
	if (!rules) return null;
	return { levels: out, extraLan: ranges, signin: rules };
}

/**
 * The refusal sentence of a save that would lock the saving network out of the policy, else null. `reclassify` says which network
 * the saver is on under the new extra LAN ranges: a save that removes the range the saver comes in through moves them to a network
 * whose Settings may be hidden, and is refused with the same sentence.
 */
export function saveGuard(
	next: Policy,
	network: Network,
	reclassify?: (extraLan: readonly string[]) => Network,
): string | null {
	const lockedOut = () => lockedOutMessage(network);
	if (next.levels.settings[network] !== "full") return lockedOut();
	// The saver stays signed in until their next call, but could never sign in again from here.
	const noSignIn = (from: Network) =>
		`This would stop you from signing in from ${NETWORK_TEXT[from]}.`;
	if (!next.signin[network].allowed) return noSignIn(network);
	if (reclassify) {
		// Where the saver would be once the extra LAN ranges are the new ones: the same two rules apply there (Settings reachable, and
		// sign-in on, or they could never sign in again from the place they then are).
		const after = reclassify(next.extraLan);
		if (next.levels.settings[after] !== "full") return lockedOut();
		if (!next.signin[after].allowed) return noSignIn(after);
	}
	return null;
}

const KEY = "access.policy";

/**
 * A stored policy from before an app existed or before the sign-in rules: the apps it lacks are filled in, the `code` level (gone)
 * reads as `full`, the sign-in rules are read tolerantly (`readSignIn`), then it is validated like any other (a malformed cell is
 * still null). `network` starts from the stored `activity` cells (it was part of Activity); any other absent app takes its preset
 * row, hidden on a network where every stored app is hidden. Only `readPolicy` uses this; what the owner saves must be
 * complete (`validatePolicy`).
 */
export function upgradePolicy(stored: unknown): Policy | null {
	if (typeof stored !== "object" || stored === null) return null;
	const { levels, signin } = stored as { levels?: unknown; signin?: unknown };
	if (typeof levels !== "object" || levels === null) return null;
	const have = levels as Record<string, unknown>;
	const filled: Record<string, unknown> = { ...have };
	// A network that was closed to every app stays closed to one that comes new.
	const rows = APP_IDS.map((app) => have[app]).filter(
		(cells) => typeof cells === "object" && cells !== null,
	) as Partial<Record<Network, unknown>>[];
	const closed = NETWORKS.filter(
		(network) =>
			rows.length > 0 && rows.every((cells) => cells[network] === "hidden"),
	);
	for (const app of APP_IDS) {
		if (have[app] !== undefined) continue;
		const from =
			app === "network" && have.activity !== undefined
				? have.activity
				: PRESET.levels[app];
		const cells = structuredClone(from) as Record<string, unknown>;
		for (const network of closed) cells[network] = "hidden";
		filled[app] = cells;
	}
	// `code` was "full once a 2FA code unlocked the app"; sign-in asks for 2FA now, so the stored intent is `full`.
	for (const app of APP_IDS) {
		const cells = filled[app];
		if (typeof cells !== "object" || cells === null) continue;
		const fixed: Record<string, unknown> = { ...cells };
		for (const [network, level] of Object.entries(fixed))
			if (level === "code") fixed[network] = "full";
		filled[app] = fixed;
	}
	return validatePolicy({
		...stored,
		levels: filled,
		signin: readSignIn(signin),
	});
}

/**
 * Whether the stored policy still names the former `code` level in some cell (it reads as `full`). Settings says once that the
 * level is gone; the next save writes the cells as `full` and this turns false.
 */
export function hadCodeCells(db: Db): boolean {
	const stored = db.select().from(setting).where(eq(setting.key, KEY)).get();
	const levels = (stored?.value as { levels?: unknown } | undefined)?.levels;
	if (typeof levels !== "object" || levels === null) return false;
	return Object.values(levels).some(
		(cells) =>
			typeof cells === "object" &&
			cells !== null &&
			Object.values(cells).includes("code"),
	);
}

/** The stored policy; missing or invalid reads as the recommended preset. An older one gains the apps it lacks (`upgradePolicy`). */
export function readPolicy(db: Db): Policy {
	const stored = db.select().from(setting).where(eq(setting.key, KEY)).get();
	return upgradePolicy(stored?.value) ?? structuredClone(PRESET);
}

function changedCells(before: Policy, after: Policy): string[] {
	const changes: string[] = [];
	for (const app of APP_IDS)
		for (const network of NETWORKS) {
			const a = before.levels[app][network];
			const b = after.levels[app][network];
			if (a !== b) changes.push(`${app}.${network}: ${a} -> ${b}`);
		}
	if (before.extraLan.join(",") !== after.extraLan.join(","))
		changes.push(`extraLan: ${after.extraLan.join(",") || "none"}`);
	for (const network of NETWORKS)
		for (const field of [
			"allowed",
			"newDevices",
			"idleMinutes",
			"maxHours",
			"passkeyOnly",
		] as const) {
			const a = before.signin[network][field];
			const b = after.signin[network][field];
			if (a !== b) changes.push(`signin.${network}.${field}: ${a} -> ${b}`);
		}
	return changes;
}
/** The stored policy as text, to tell whether it is another one; empty without one. */
export function storedPolicy(db: Db): string {
	const stored = db.select().from(setting).where(eq(setting.key, KEY)).get();
	return stored ? JSON.stringify(stored.value) : "";
}

const written = new WeakMap<Db, Set<() => void>>();

/** `listener` is told after each policy this process wrote to `db`, once the write and what surrounds it are done. */
export function onPolicyWritten(db: Db, listener: () => void): () => void {
	const listeners = written.get(db) ?? new Set();
	written.set(db, listeners);
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** A save names the policy it started from; if another one is stored, the page shows it first (CONFLICT). */
export function assertUnchanged(before: Policy, base: Policy): void {
	if (changedCells(before, base).length > 0)
		throw new NeoError(
			"CONFLICT",
			"This policy was changed elsewhere meanwhile. Look at the list again, then save.",
		);
}

/**
 * Stores the policy and audits `access.policy.changed` (or `opts.action`) with the cells that changed.
 * Throws on a policy that does not validate, and, with `opts.base`, on a stored one that is no longer that.
 */
export function writePolicy(
	db: Db,
	policy: Policy,
	actor: string,
	now: number,
	opts: {
		ip?: string;
		action?: string;
		/** The policy the change was made on; checked against the stored one in the same transaction. */
		base?: Policy;
		/** Added to the audit row's `detail` next to the changed cells. */
		detail?: Record<string, unknown>;
	} = {},
): void {
	const value = validatePolicy(policy);
	if (!value) throw new Error("not a valid access policy");
	db.$client.transaction(() => {
		const before = readPolicy(db);
		if (opts.base) assertUnchanged(before, opts.base);
		db.insert(setting)
			.values({ key: KEY, value, updatedAt: now })
			.onConflictDoUpdate({
				target: setting.key,
				set: { value, updatedAt: now },
			})
			.run();
		writeAudit(db, now, {
			actor,
			action: opts.action ?? "access.policy.changed",
			...(opts.ip !== undefined && { ip: opts.ip }),
			detail: { changes: changedCells(before, value), ...opts.detail },
		});
	})();
	// Later in this turn: a caller may have a transaction around this one.
	queueMicrotask(() => {
		for (const listener of written.get(db) ?? []) listener();
	});
}

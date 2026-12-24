import { join } from "node:path";
import {
	type ComposeCheck,
	type EnvKind,
	type EnvSummary,
	type EnvVar,
	type EnvVarInput,
	NeoError,
	SECRET_KEY_RE,
} from "@neo/shared";
import { and, eq } from "drizzle-orm";
import type { Db } from "../db/open.js";
import { stackEnv } from "../db/schema.js";
import type { SecretStore } from "../secrets/store.js";
import { firstSilent } from "./answers.js";
import { parseDotenv } from "./dotenv.js";
import { envFileLine, writeEnvFile } from "./envfile.js";
import type { StackLayout } from "./layout.js";
import { readStackFile } from "./stack-file.js";
import type { StackRow, StackStore } from "./store.js";

/** What `StackEnv` needs from the stack service (kept narrow so the two do not import each other). */
export interface EnvHost {
	require(name: string): StackRow;
	layoutOf(row: StackRow): StackLayout;
	/** The `${VARIABLES}` of the stack's current compose text. */
	variables(row: StackRow): Promise<ComposeCheck["variables"]>;
	/** The stack's variables or its text changed: cached analyses are stale. */
	changed(row: StackRow): void;
}

export interface Materialised {
	stackEnv: string;
	secretsEnv: string;
	/** The secret values, for the log redactor of the job that uses the files. */
	secretValues: string[];
}

const secretName = (id: string, key: string) => `stack/${id}/env/${key}`;
/** What stands for a secret's value where the value of another time is meant (`materialise`). */
const UNKNOWN_SECRET = "neod-value-unknown";

/**
 * The variables neo passes to Compose (`stack.env` for plain values, `secrets.env` for secrets). Secret values live
 * only in the sealed store; the table keeps the key, the kind and the time. `list` never returns a secret. The files a
 * deploy needs are written by `materialise` into the stack's state folder (0600, atomic); nothing here logs a value.
 */
export class StackEnv {
	constructor(
		private readonly db: Db,
		private readonly store: StackStore,
		private readonly secrets: SecretStore,
		private readonly host: EnvHost,
		private readonly clock: () => number,
	) {}

	private rows(stackId: string) {
		return this.db
			.select()
			.from(stackEnv)
			.where(eq(stackEnv.stackId, stackId))
			.all()
			.sort((a, b) => a.key.localeCompare(b.key));
	}

	private dotenv(row: StackRow): { key: string; value: string }[] {
		try {
			const layout = this.host.layoutOf(row);
			// (a `.env` neod does not read lists nothing: these values go to the browser)
			const text = readStackFile(layout.dotEnv, { root: layout.projectDir });
			return parseDotenv(text ?? "").entries;
		} catch {
			return [];
		}
	}

	async list(name: string): Promise<EnvSummary> {
		const row = this.host.require(name);
		const variables = await this.host.variables(row);
		const used = new Map(variables.map((v) => [v.name, v]));
		const own = this.rows(row.id);
		const ownKeys = new Set(own.map((r) => r.key));
		const vars: EnvVar[] = own.map((r) => ({
			key: r.key,
			kind: r.kind,
			value: r.kind === "secret" ? null : r.valuePlain,
			origin: "neo",
			usedBy: used.get(r.key)?.usedBy ?? [],
			updatedAt: r.updatedAt,
		}));
		// (not waited for in a folder that does not answer: reading it would hold up all of neod)
		const silent = await firstSilent([this.host.layoutOf(row).dotEnv]);
		const fromDotenv = silent === null ? this.dotenv(row) : [];
		const dotenvKeys = new Set(fromDotenv.map((e) => e.key));
		for (const e of fromDotenv) {
			// The project's file is not encrypted, but a secret-looking value does not go to the browser without a re-login.
			const secretLike = SECRET_KEY_RE.test(e.key);
			vars.push({
				key: e.key,
				kind: secretLike ? "secret" : "plain",
				value: secretLike ? null : e.value,
				origin: "dotenv",
				usedBy: used.get(e.key)?.usedBy ?? [],
				updatedAt: null,
			});
		}
		for (const v of variables) {
			if (ownKeys.has(v.name) || dotenvKeys.has(v.name) || !v.hasDefault)
				continue;
			vars.push({
				key: v.name,
				kind: "plain",
				value: null,
				origin: "compose",
				usedBy: v.usedBy,
				updatedAt: null,
			});
		}
		return {
			vars,
			missing: variables
				.filter(
					(v) =>
						!ownKeys.has(v.name) && !dotenvKeys.has(v.name) && !v.hasDefault,
				)
				.map((v) => v.name),
			unused: own.filter((r) => !used.has(r.key)).map((r) => r.key),
			dirty: this.dirty(row),
		};
	}

	/**
	 * Whether the variables differ from the deployed revision: a plain value changed, a key came or went, or a secret was
	 * set again since that revision (the old value cannot be compared, so its time is).
	 */
	dirty(row: StackRow): boolean {
		if (row.deployedRev === null) return false;
		const deployed = this.store.revision(row.id, row.deployedRev);
		if (!deployed) return false;
		const own = this.rows(row.id);
		const plain = Object.fromEntries(
			own.filter((r) => r.kind === "plain").map((r) => [r.key, r.valuePlain]),
		);
		const same = (a: Record<string, unknown>, b: Record<string, unknown>) => {
			const ak = Object.keys(a).sort();
			const bk = Object.keys(b).sort();
			return (
				ak.length === bk.length &&
				ak.every((k, i) => k === bk[i] && a[k] === b[k])
			);
		};
		if (!same(plain, deployed.envPlain)) return true;
		const secrets = own.filter((r) => r.kind === "secret");
		const keys = secrets.map((r) => r.key).sort();
		const was = [...deployed.secretKeys].sort();
		if (keys.length !== was.length || keys.some((k, i) => k !== was[i]))
			return true;
		return secrets.some((r) => r.updatedAt > deployed.at);
	}

	/** Stores one variable; a secret goes to the sealed store, a plain value to the table. */
	set(name: string, key: string, kind: EnvKind, value: string): void {
		const row = this.host.require(name);
		// Refused here, not at the next deploy: a value Compose cannot carry (NUL, broken Unicode).
		envFileLine(key, value);
		const now = this.clock();
		if (kind === "secret") this.secrets.put(secretName(row.id, key), value);
		else if (this.secrets.available)
			this.secrets.delete(secretName(row.id, key));
		this.db
			.insert(stackEnv)
			.values({
				stackId: row.id,
				key,
				kind,
				valuePlain: kind === "plain" ? value : null,
				updatedAt: now,
			})
			.onConflictDoUpdate({
				target: [stackEnv.stackId, stackEnv.key],
				set: {
					kind,
					valuePlain: kind === "plain" ? value : null,
					updatedAt: now,
				},
			})
			.run();
		this.host.changed(row);
	}

	/** Sets several at create time; nothing is stored when one of them is refused. */
	setMany(name: string, vars: EnvVarInput[]): void {
		for (const v of vars) envFileLine(v.key, v.value);
		if (vars.some((v) => v.kind === "secret") && !this.secrets.available)
			throw new NeoError("UNAVAILABLE", "the secret key is not loaded");
		for (const v of vars) this.set(name, v.key, v.kind, v.value);
	}

	delete(name: string, key: string): void {
		const row = this.host.require(name);
		this.db
			.delete(stackEnv)
			.where(and(eq(stackEnv.stackId, row.id), eq(stackEnv.key, key)))
			.run();
		if (this.secrets.available) this.secrets.delete(secretName(row.id, key));
		this.host.changed(row);
	}

	import(
		name: string,
		text: string,
		secretsByName: boolean,
	): {
		added: number;
		updated: number;
		skipped: { line: number; reason: string }[];
	} {
		const row = this.host.require(name);
		const parsed = parseDotenv(text);
		const skipped = [...parsed.skipped];
		const existing = new Set(this.rows(row.id).map((r) => r.key));
		let added = 0;
		let updated = 0;
		for (const e of parsed.entries) {
			const kind: EnvKind =
				secretsByName && SECRET_KEY_RE.test(e.key) ? "secret" : "plain";
			if (kind === "secret" && !this.secrets.available) {
				skipped.push({
					line: 0,
					reason: `${e.key}: the secret key is not loaded`,
				});
				continue;
			}
			try {
				this.set(name, e.key, kind, e.value);
			} catch (error) {
				if (error instanceof NeoError && error.code === "INVALID") {
					skipped.push({ line: 0, reason: `${e.key}: ${error.message}` });
					continue;
				}
				throw error;
			}
			if (existing.has(e.key)) updated++;
			else added++;
			existing.add(e.key);
		}
		return { added, updated, skipped };
	}

	/** A `.env` text. Secrets are left out unless asked for (the caller has checked the login age). */
	export(name: string, includeSecrets: boolean): string {
		const row = this.host.require(name);
		const lines: string[] = [];
		const left: string[] = [];
		for (const r of this.rows(row.id)) {
			if (r.kind === "plain")
				lines.push(envFileLine(r.key, r.valuePlain ?? ""));
			else if (includeSecrets)
				lines.push(envFileLine(r.key, this.secretValue(row.id, r.key)));
			else left.push(r.key);
		}
		if (left.length > 0)
			lines.push(`# secrets not exported: ${left.join(", ")}`);
		return `${lines.join("\n")}\n`;
	}

	reveal(name: string, key: string): string {
		const row = this.host.require(name);
		const r = this.rows(row.id).find((x) => x.key === key);
		if (!r) throw new NeoError("NOT_FOUND", `${key} is not set`);
		return r.kind === "secret"
			? this.secretValue(row.id, key)
			: (r.valuePlain ?? "");
	}

	private secretValue(stackId: string, key: string): string {
		const s = this.secrets.get(secretName(stackId, key));
		if (!s) throw new NeoError("NOT_FOUND", `the secret ${key} has no value`);
		return s.reveal();
	}

	/**
	 * The current values of the stack's secrets, for the redactor of a job's log. Writes nothing; a secret that cannot be
	 * read (the key is not loaded) is skipped, the log then only has the shape-based redaction.
	 */
	secretValues(row: StackRow): string[] {
		return Object.values(this.secretMap(row));
	}

	/** The same as `secretValues`, by name (what the apply input of an action carries to learn them). */
	secretMap(row: StackRow): Record<string, string> {
		const out: Record<string, string> = {};
		for (const r of this.rows(row.id)) {
			if (r.kind !== "secret") continue;
			try {
				const value = this.secretValue(row.id, r.key);
				if (value !== "") out[r.key] = value;
			} catch {
				// unreadable: nothing to learn
			}
		}
		return out;
	}

	/** The plain values and the names of the secrets, as a revision keeps them. */
	snapshot(name: string): {
		plain: Record<string, string>;
		secretKeys: string[];
	} {
		const row = this.host.require(name);
		return this.snapshotOf(row);
	}

	snapshotOf(row: StackRow): {
		plain: Record<string, string>;
		secretKeys: string[];
	} {
		const own = this.rows(row.id);
		return {
			plain: Object.fromEntries(
				own
					.filter((r) => r.kind === "plain")
					.map((r) => [r.key, r.valuePlain ?? ""]),
			),
			secretKeys: own.filter((r) => r.kind === "secret").map((r) => r.key),
		};
	}

	/**
	 * Writes `stack.env` and `secrets.env` (0600, atomic) for a deploy. `plain` replaces the stored plain values (a
	 * rollback deploys the revision's snapshot); secrets always have their current value.
	 */
	materialise(
		row: StackRow,
		opts: {
			dir?: string;
			plain?: Record<string, string>;
			/**
			 * false: leave the secrets out (an empty secrets file), for a host whose key is not loaded. "unknown": a
			 * stand-in instead of each value, for a model that must not take today's secret for the one of back then.
			 */
			secrets?: boolean | "unknown";
		} = {},
	): Materialised {
		const l = this.host.layoutOf(row);
		const stackEnvPath = opts.dir ? join(opts.dir, "stack.env") : l.stackEnv;
		const secretsEnvPath = opts.dir
			? join(opts.dir, "secrets.env")
			: l.secretsEnv;
		const values = this.values(row, opts);
		writeEnvFile(
			stackEnvPath,
			Object.entries(values.plain).map(([key, value]) => ({ key, value })),
		);
		writeEnvFile(
			secretsEnvPath,
			Object.entries(values.secret).map(([key, value]) => ({ key, value })),
		);
		return {
			stackEnv: stackEnvPath,
			secretsEnv: secretsEnvPath,
			secretValues: Object.values(values.secret).filter((v) => v !== ""),
		};
	}

	/**
	 * What `materialise` writes, as values: the plain variables (`plain` replaces the stored ones) and the secrets with their
	 * current value. A secret that cannot be read throws.
	 */
	values(
		row: StackRow,
		opts: {
			plain?: Record<string, string>;
			secrets?: boolean | "unknown";
		} = {},
	): { plain: Record<string, string>; secret: Record<string, string> } {
		const own = this.rows(row.id);
		const plain =
			opts.plain ??
			Object.fromEntries(
				own
					.filter((r) => r.kind === "plain")
					.map((r) => [r.key, r.valuePlain ?? ""]),
			);
		const secret = Object.fromEntries(
			own
				.filter((r) => r.kind === "secret" && opts.secrets !== false)
				.map((r) => [
					r.key,
					opts.secrets === "unknown"
						? UNKNOWN_SECRET
						: this.secretValue(row.id, r.key),
				]),
		);
		return { plain, secret };
	}
}

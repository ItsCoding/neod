import { lstatSync } from "node:fs";
import Database from "better-sqlite3";

// A database of neod that was restored from a backup is signed out before it is used: no session, approved browser, app
// sign-in (also one from outside, and the key that signs for those) or API token of it counts. The password, the second factor, recovery codes, passkeys and Drop links stay as they
// are in the backup. Both ways of restoring neod call this on the staged file (`cli/restore-self.ts`,
// `backups/neo-self/restore.ts`). Plain SQL, each step only where its table is there: the backup may be older than this neod.

/** Tables of which a restore ends or removes what signs somebody in (of `sealed_secret` only the signing keys). */
export const ENDED_TABLES: readonly string[] = [
	"api_token",
	// the Assistant's leaves end; their record stays
	"app_assistant_access",
	"app_grant",
	"app_invite",
	"app_pass_key",
	// guests are switched off, never removed; the owner's row is left alone
	"app_person",
	"app_session",
	"login_approval",
	"login_approval_mark",
	"login_device",
	// a waiting browser and an approval not yet picked up; the answered ones stay in the owner's list
	"login_request",
	"oidc_key",
	"oidc_record",
	"sealed_secret",
	"session",
	"signin_failure",
];

/** Tables with such names that stay as they are in the backup. */
export const KEPT_TABLES: readonly string[] = [
	"api_token_call",
	"app_access",
	"app_assistant_request",
	"app_client",
	"app_passkey",
	"app_public",
	"drop_device",
	"drop_link",
	// a number and a time per link
	"drop_link_stat",
	"lan_device",
	// Memory: a computer signs in with its API token, which ends; these three hold no access of their own
	"memory_device",
	"memory_grant",
	"memory_session",
	"oidc_client",
	"oidc_client_access",
	"passkey",
	"push_subscription",
	"session_transport",
	"ssh_key",
	"terminal_session",
	"totp_recovery_code",
];

/**
 * Signs everybody out in the database file at `database` (not yet in use). Null: done. Else why not, as the error code of
 * SQLite or the file system (nothing of the data): the restore must not go on.
 */
export function signEverybodyOut(database: string, now: number): string | null {
	let client: Database.Database | null = null;
	try {
		// A link could name another file: only a plain file is written.
		if (!lstatSync(database).isFile()) return "NOT_A_FILE";
		const open = new Database(database, { fileMustExist: true });
		client = open;
		open.pragma("secure_delete = ON");
		const columns = (table: string): Set<string> =>
			new Set(
				(open.pragma(`table_info(${table})`) as { name: string }[]).map(
					(column) => column.name,
				),
			);
		const has = (table: string) => columns(table).size > 0;
		open.transaction(() => {
			for (const table of [
				// the grants first: a guest's hang on the sessions
				"app_grant",
				"app_session",
				"app_invite",
				"login_approval",
				"login_approval_mark",
				"signin_failure",
				"app_pass_key",
				"oidc_record",
				"oidc_key",
			])
				if (has(table)) open.prepare(`delete from ${table}`).run();
			if (has("login_request"))
				open
					.prepare(
						"delete from login_request where state = 'waiting' or (state = 'approved' and taken_at is null)",
					)
					.run();
			if (has("sealed_secret"))
				open
					.prepare(
						"delete from sealed_secret where name like 'app-login/pass-key/%' or name like 'app-login/provider-key/%'",
					)
					.run();
			// a guest gets in again when the owner says so; the owner's row is not a guest's and stays as it is
			if (columns("app_person").has("kind"))
				open
					.prepare(
						"update app_person set state = 'off', updated_at = ? where kind = 'guest' and state in ('invited', 'active')",
					)
					.run(now);
			// their passkeys are as the backup had them, one removed since included: switching them on says so
			if (columns("app_person").has("restored_at"))
				open
					.prepare(
						"update app_person set restored_at = ? where kind = 'guest' and state != 'removed'",
					)
					.run(now);
			// the owner stays as they are; their passkeys for outside wait until they have looked through them
			if (columns("app_person").has("restored_at"))
				open
					.prepare("update app_person set restored_at = ? where kind = 'owner'")
					.run(now);
			// neod's login method at Cloudflare is as the backup had it: nothing there changes until the owner says so
			if (has("setting"))
				open
					.prepare(
						"update setting set value = json_set(value, '$.afterRestore', json('true')) where key = 'signin-cloudflare-method' and json_valid(value)",
					)
					.run();
			if (has("app_assistant_access"))
				open
					.prepare(
						"update app_assistant_access set ended_at = ? where ended_at is null",
					)
					.run(now);
			const sessions = columns("session");
			if (sessions.size > 0) {
				// Also a session that had ended by time: it is ended on purpose now, so no run goes on under it.
				const reason = sessions.has("ended_by") ? ", ended_by = 'revoked'" : "";
				open
					.prepare(
						`update session set revoked_at = coalesce(revoked_at, ?)${reason}`,
					)
					.run(now);
			}
			if (has("login_device"))
				open
					.prepare(
						"update login_device set revoked_at = ? where revoked_at is null",
					)
					.run(now);
			if (has("api_token"))
				open
					.prepare(
						"update api_token set revoked_at = ? where revoked_at is null",
					)
					.run(now);
			if (has("audit"))
				open
					.prepare(
						"insert into audit (ts, actor, action) values (?, 'restore', 'restore.signed-out')",
					)
					.run(now);
		})();
		// The swap moves the database file alone: leaving write-ahead mode puts all of the change into it.
		return open.pragma("journal_mode = DELETE", { simple: true }) === "delete"
			? null
			: "SQLITE_BUSY";
	} catch (error) {
		const code = (error as { code?: unknown }).code;
		return typeof code === "string" ? code : "UNKNOWN";
	} finally {
		client?.close();
	}
}

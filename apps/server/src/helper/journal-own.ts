import { createHash } from "node:crypto";

// Each question the panel asks a box is a sign-in there, and a sign-in writes about ten lines to the box's log. A page that follows
// that log would show itself, more with every look. The reader on a box leaves exactly those lines out and says how many.
//
// Nothing a stranger can bring about may go with them: who wrote a line is told by the fields journald sets itself (`_COMM`, `_UID`,
// `_PID`), the account is the one that only the panel's control key opens, and a sign-in counts only with that very key and from the
// address it is bound to. PAM and logind name the account and no key, so their lines go for any sign-in to it; the line of sshd that
// says who came in stays when it was somebody else. A refused or half-done attempt is always shown, whoever it is for.

export interface OwnConnection {
	/** The number of the account `neo`. */
	uid: number;
	/** The addresses in `from="…"` of the control key. */
	from: ReadonlySet<string>;
	/** The fingerprint of that key, as sshd writes it. */
	fingerprint: string;
}

/** Read from the box's own files; null where the key names no address or is none, or there is no such account. */
export function ownConnection(
	agentKeys: string,
	passwd: string,
): OwnConnection | null {
	const [, from, key] =
		/^[^\n"]{0,100}from="([^"\n]{1,400})"[^\n]{0,400}? (?:ssh|ecdsa)-[\w-]{1,40} ([A-Za-z0-9+/]{16,2000}={0,2})(?:\s|$)/m.exec(
			agentKeys,
		) ?? [];
	const uid = /^neo:[^:\n]*:(\d{1,10}):/m.exec(passwd)?.[1];
	if (!from || !key || !uid) return null;
	const digest = createHash("sha256").update(Buffer.from(key, "base64"));
	return {
		uid: Number(uid),
		from: new Set(from.split(",")),
		fingerprint: `SHA256:${digest.digest("base64").replace(/=+$/, "")}`,
	};
}

/** The fields of an entry this looks at; what is no text is null. */
export interface OwnFields {
	message: string | null;
	comm: string | null;
	uid: string | null;
	pid: string | null;
	unit: string | null;
	/** The account logind names, a field of its own entries. */
	userId: string | null;
}

const ACCOUNT = "neo";
const SSHD = new Set(["sshd", "sshd-session"]);

const ACCEPTED =
	/^Accepted publickey for neo from (\S{1,64}) port \d{1,5} ssh2: [\w@.-]{1,64} (SHA256:[\w+/=]{1,64})$/;
const LEFT = /^Disconnected from user neo (\S{1,64}) port \d{1,5}$/;
const RECEIVED =
	/^Received disconnect from (\S{1,64}) port \d{1,5}:11: disconnected by user$/;
const PAM =
	/^pam_unix\((?:sshd|systemd-user):session\): session (?:opened|closed) for user neo(?:\(uid=\d+\) by (?:neo)?\(uid=\d+\))?$/;
const NEW_SESSION =
	/^New session '?(\w{1,32})'? of user '?neo'?(?: with .{1,100})?\.$/;
const OLD_SESSION =
	/^(?:Removed session '?(\w{1,32})'?\.|Session '?(\w{1,32})'? logged out\. Waiting for processes to exit\.)$/;
const STARTED_SCOPE =
	/^Started session-(\w{1,32})\.scope - Session \w{1,32} (?:of|by) [Uu]ser neo\.$/;
const SCOPE_END =
	/^session-(\w{1,32})\.scope: (?:Deactivated successfully\.|Consumed [^\n]{1,200})$/;
/** What the account's own systemd says when it starts and ends with a session. */
const USER_MANAGER =
	/^(?:Queued start job for default target |Reached target |Stopped target |Listening on |Closed |Startup finished in |Created slice |Removed slice |Activating special unit exit\.target|Finished systemd-exit\.service|Starting systemd-exit\.service|Starting dbus\.socket|Starting systemd-tmpfiles|Finished systemd-tmpfiles)/;

/** For each entry, whether it is about the panel's own connection. The order of the entries does not matter. */
export function ownEntries(
	entries: readonly OwnFields[],
	own: OwnConnection,
): boolean[] {
	const uid = String(own.uid);
	const sessions = new Set<string>();
	const pids = new Set<string>();
	const strangers = new Set<string>();
	for (const e of entries) {
		const text = e.message ?? "";
		if (e.uid === "0" && e.comm === "systemd-logind") {
			const id = NEW_SESSION.exec(text)?.[1];
			if (id) sessions.add(id);
		} else if (e.pid === "1" && e.comm === "systemd") {
			const id = STARTED_SCOPE.exec(text)?.[1];
			if (id) sessions.add(id);
		} else if (e.comm && SSHD.has(e.comm) && e.pid) {
			const accepted = ACCEPTED.exec(text);
			const from = (accepted ?? LEFT.exec(text))?.[1];
			if (accepted && accepted[2] !== own.fingerprint) strangers.add(e.pid);
			else if (from && own.from.has(from)) pids.add(e.pid);
		}
	}
	const units = [
		`user@${uid}.service`,
		`user-runtime-dir@${uid}.service`,
		`user-${uid}.slice`,
		`run-user-${uid}.mount`,
	];
	const manager = new RegExp(
		`^(?:(?:Starting|Started|Stopping|Stopped|Finished|Created slice|Removed slice) (?:${units
			.map((unit) => unit.replaceAll(".", "\\."))
			.join("|")}) - [^\\n]{1,100}|(?:${units
			.map((unit) => unit.replaceAll(".", "\\."))
			.join("|")}): (?:Deactivated successfully\\.|Consumed [^\\n]{1,200}))$`,
	);
	return entries.map((e) => {
		const text = e.message;
		if (text === null) return false;
		if (e.comm && SSHD.has(e.comm) && (e.uid === "0" || e.uid === uid)) {
			if (PAM.test(text)) return true;
			if (e.pid === null || strangers.has(e.pid)) return false;
			const from = (ACCEPTED.exec(text) ??
				LEFT.exec(text) ??
				(pids.has(e.pid) ? RECEIVED.exec(text) : null))?.[1];
			return from !== undefined && own.from.has(from);
		}
		if (e.uid === "0" && e.comm === "systemd-logind") {
			if (NEW_SESSION.test(text)) return true;
			const old = OLD_SESSION.exec(text);
			const id = old?.[1] ?? old?.[2];
			return id !== undefined && (e.userId === ACCOUNT || sessions.has(id));
		}
		if (e.pid === "1" && e.comm === "systemd") {
			if (STARTED_SCOPE.test(text) || manager.test(text)) return true;
			const id = SCOPE_END.exec(text)?.[1];
			return id !== undefined && sessions.has(id);
		}
		if (e.comm === "(sd-pam)" || e.comm === "systemd")
			return (
				(e.uid === uid || e.uid === "0") &&
				e.unit === `user@${uid}.service` &&
				(PAM.test(text) || USER_MANAGER.test(text))
			);
		return false;
	});
}

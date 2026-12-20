// What the options in front of neo's key in a machine's `authorized_keys` allow, read the way OpenSSH reads them
// (auth-options.c): the options are applied in order, `restrict` switches every permission off and a later
// `port-forwarding`, `pty`, ... switches one on again. The mock terminal driver uses this to refuse a forward the way a
// real sshd does, and the installer and enrolment tests use it to pin what neo's key may do.

/** The options of neo's key on a VM (the host adds `from="127.0.0.1,::1"`, see install/lib.sh). */
export const TERMINAL_KEY_OPTIONS = "restrict,pty,port-forwarding";

export type KeyPermission =
	"pty" | "port-forwarding" | "agent-forwarding" | "X11-forwarding" | "user-rc";

const PERMISSIONS: readonly KeyPermission[] = [
	"pty",
	"port-forwarding",
	"agent-forwarding",
	"X11-forwarding",
	"user-rc",
];

/** Splits at commas that are not inside double quotes (`from="a,b"` is one option); `\"` inside a quoted value is no end. */
function splitOptions(options: string): string[] {
	const parts: string[] = [];
	let current = "";
	let quoted = false;
	let escaped = false;
	for (const char of options) {
		if (quoted && escaped) escaped = false;
		else if (quoted && char === "\\") escaped = true;
		else if (char === '"') quoted = !quoted;
		if (char === "," && !quoted) {
			parts.push(current);
			current = "";
		} else current += char;
	}
	if (current !== "") parts.push(current);
	return parts;
}

/** The permissions a key with these options has. Without `restrict` everything is on, as in sshd. */
export function keyPermissions(options: string): Set<KeyPermission> {
	const allowed = new Set<KeyPermission>(PERMISSIONS);
	for (const raw of splitOptions(options)) {
		const option = raw.trim().toLowerCase();
		if (option === "restrict") {
			allowed.clear();
			continue;
		}
		for (const permission of PERMISSIONS) {
			const name = permission.toLowerCase();
			if (option === name) allowed.add(permission);
			else if (option === `no-${name}`) allowed.delete(permission);
		}
	}
	return allowed;
}

/** May a connection with these options open a forward (`-L`, also to a unix socket)? */
export const keyAllowsForwarding = (options: string): boolean =>
	keyPermissions(options).has("port-forwarding");

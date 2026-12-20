// Which owner a cgroup scope belongs to. The paths come from the kernel's directory listing, so they hold no slash inside a
// name, but a unit name can carry anything systemd escapes (`\x2d` for a dash): the result is cleaned before it is used as a key.

export type ScopeOwner =
	| { kind: "vm"; domain: string }
	| { kind: "container"; id: string }
	| { kind: "unit"; name: string };

const MAX_NAME = 200;

/** systemd's `\xNN` escapes in a unit or path name, undone. Anything that is not a valid escape is left alone. */
export function systemdUnescape(name: string): string {
	return name.replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex: string) =>
		String.fromCharCode(Number.parseInt(hex, 16)),
	);
}

/** A name for display and for use as a series key: no control characters, not too long. */
export function cleanName(name: string): string {
	return name.replace(/\p{Cc}/gu, "?").slice(0, MAX_NAME);
}

const DOCKER_SCOPE = /^docker-([0-9a-f]{12,64})\.scope$/;
const DOCKER_DIR = /^[0-9a-f]{12,64}$/;
// libvirt: `machine-<driver>\x2d<id>\x2d<domain>.scope`; unescaped `qemu-3-name`. The domain name may itself hold dashes.
const MACHINE_SCOPE = /^machine-([\s\S]+)\.scope$/;
const MACHINE_UNESCAPED = /^[a-z0-9_]+-\d+-([\s\S]+)$/;

/** The owner of a scope path from `ScopeSnapshot` (relative to the cgroup root), or null for one that is not shown. */
export function ownerOfScope(path: string): ScopeOwner | null {
	const parts = path.split("/");
	if (path === "user.slice") return { kind: "unit", name: "user.slice" };
	if (parts.length !== 2) return null;
	const [parent, leaf] = parts as [string, string];
	if (parent === "machine.slice") {
		const m = MACHINE_SCOPE.exec(leaf);
		if (!m?.[1]) return null;
		const inner = MACHINE_UNESCAPED.exec(systemdUnescape(m[1]));
		return inner?.[1] ? { kind: "vm", domain: cleanName(inner[1]) } : null;
	}
	if (parent === "system.slice") {
		const d = DOCKER_SCOPE.exec(leaf);
		if (d?.[1]) return { kind: "container", id: d[1] };
		if (leaf.endsWith(".service"))
			return { kind: "unit", name: cleanName(systemdUnescape(leaf)) };
		return null;
	}
	if (parent === "docker" && DOCKER_DIR.test(leaf))
		return { kind: "container", id: leaf };
	return null;
}

/** Whether a Docker container id from `docker` (64 hex) is the one a scope id names (the scope may carry a prefix). */
export const sameContainerId = (full: string, scopeId: string): boolean =>
	full === scopeId || (scopeId.length >= 12 && full.startsWith(scopeId));

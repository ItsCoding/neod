import { type MountName, mountPointOf } from "@neo/shared";
import { parseMountinfo } from "../../mountinfo.js";

/**
 * Shares of one file system on the NAS share the kernel's counters, so they are counted, judged and shown as one group
 * (design 3.2). Everywhere numbers or causes are meant, "share" means such a group.
 */
export interface ShareGroup {
	/** The share's name; for several the names in alphabetical order. */
	label: string;
	members: MountName[];
	/** `major:minor` of the file system; null when the share is not mounted. */
	device: string | null;
}

/** `mountinfo` of the host's namespace, and the names of the shares that are set up. */
export function shareGroups(
	mountinfo: string,
	names: readonly MountName[],
): ShareGroup[] {
	const mounts = parseMountinfo(mountinfo);
	const groups = new Map<
		string,
		{ members: MountName[]; device: string | null }
	>();
	for (const name of [...names].sort()) {
		const point = mountPointOf(name);
		// The NFS mount, never the automount that waits under it.
		const device =
			mounts.findLast((m) => m.mountPoint === point && /^nfs4?$/.test(m.fstype))
				?.dev ?? null;
		const key = device ?? `not mounted ${name}`;
		const group = groups.get(key);
		if (group) group.members.push(name);
		else groups.set(key, { members: [name], device });
	}
	return [...groups.values()]
		.map((g) => ({ label: g.members.join(", "), ...g }))
		.sort((a, b) => a.label.localeCompare(b.label));
}

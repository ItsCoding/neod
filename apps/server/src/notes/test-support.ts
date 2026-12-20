import type { NotesBind } from "./storage.js";

// Tests only: a bind of the Notes folder whose mount table says what a test wants it to say.

/**
 * A mountinfo line for an NFS mount at `path`, in the shape the kernel prints for a bind of `<export>/neo-notes`: the root of an
 * NFS mount is always `/` (nfs_show_path) and the source is the path of the mount's own root directory (nfs_show_devname), so the
 * folder shows as source `server:/export/neo-notes`. (Not yet copied from the NUC; the shape is from fs/nfs/super.c.)
 */
export const mountinfoLine = (
	path: string,
	source = "192.168.1.20:/volume1/neo/neo-notes",
	root = "/",
	fstype = "nfs",
): string =>
	`36 25 0:40 ${root} ${path} rw,nosuid,nodev,noexec,relatime shared:99 - ${fstype} ${source} rw,vers=3,hard`;

export interface FakeBind extends NotesBind {
	/** Replaces the mount table (an empty string: nothing is mounted at the path). */
	set(table: string): void;
	requested: number;
}

/** A bind at `path` that starts out mounted from the default share of `fakeNas` (server 192.168.1.20, export /volume1/neo). */
export function fakeBind(path: string, table?: string): FakeBind {
	let text = table ?? mountinfoLine(path);
	const bind: FakeBind = {
		path,
		mountinfo: async () => text,
		set(next) {
			text = next;
		},
		requested: 0,
		request() {
			bind.requested++;
		},
	};
	return bind;
}

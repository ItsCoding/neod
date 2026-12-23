import type { AutoUpdateKind, Machine, Stack } from "@neo/shared";

/** One thing auto-update can act on or tell the owner about. */
export interface InventoryEntry {
	kind: AutoUpdateKind;
	/** The stack id, the project id, the machine id, `host` or the container name. */
	ref: string;
	name: string;
	git: boolean;
	/** The updates the last check knows of (a count), or null when unknown. */
	waiting: number | null;
}

export interface InventorySources {
	stacks(): Promise<Stack[]>;
	machines(): Machine[];
	/** Whether the machine is an enrolled Debian VM neo can look into. */
	isDebianEnrolled(m: Machine): boolean;
	/** The containers (stopped ones too) whose compose project is not a neo stack. */
	looseContainers(): Promise<{ name: string; image: string }[]>;
	imageStatus(ref: string): { available: boolean } | null;
	hostWaiting(): number | null;
	vmWaiting(machineId: string): number | null;
	/** Absent: the `image-project` kind is not listed. */
	imageProjects?(): Promise<{ id: string; name: string }[]>;
}

/**
 * The containers that belong to no neo stack, whatever their state: an item must not come and go with the state of its
 * container (a stopped one keeps the owner's mode, its history and its notices; it can have an image update to tell about).
 */
export function looseOf(
	containers: {
		name: string;
		image: string;
		state: string;
		stack: string | null;
		/** The compose project label. The driver's records have no `stack` (it is null), so a neo stack is told by its project. */
		project?: string | null;
	}[],
	stackNames: ReadonlySet<string> = new Set(),
): { name: string; image: string }[] {
	return containers
		.filter(
			(c) =>
				c.stack === null && !(c.project != null && stackNames.has(c.project)),
		)
		.map((c) => ({ name: c.name, image: c.image }));
}

/**
 * Every item, from the sources. A source that fails fails the whole call: the caller keeps its stored items, because a
 * list with a hole in it would make it forget the settings of everything that is missing.
 */
export async function buildInventory(
	s: InventorySources,
): Promise<InventoryEntry[]> {
	const out: InventoryEntry[] = [];
	for (const stack of await s.stacks()) {
		// a stack on another box has no backup, so it is not one that may update by itself
		if (stack.box) continue;
		out.push({
			kind: "stack",
			ref: stack.id,
			name: stack.name,
			git: stack.source === "git",
			waiting: stack.images.filter((ref) => s.imageStatus(ref)?.available)
				.length,
		});
	}
	for (const m of s.machines())
		if (s.isDebianEnrolled(m))
			out.push({
				kind: "vm",
				ref: m.id,
				name: m.name,
				git: false,
				waiting: s.vmWaiting(m.id),
			});
	out.push({
		kind: "host",
		ref: "host",
		name: "Host",
		git: false,
		waiting: s.hostWaiting(),
	});
	for (const c of await s.looseContainers())
		out.push({
			kind: "container",
			ref: c.name,
			name: c.name,
			git: false,
			waiting: s.imageStatus(c.image)?.available ? 1 : 0,
		});
	if (s.imageProjects)
		for (const p of await s.imageProjects())
			out.push({
				kind: "image-project",
				ref: p.id,
				name: p.name,
				git: false,
				waiting: null,
			});
	return out;
}

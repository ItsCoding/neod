import type { DiskAppKind } from "@neo/shared";
import {
	cleanName,
	ownerOfScope,
	sameContainerId,
	systemdUnescape,
} from "../activity/scopes.js";

// Which app a cgroup belongs to. Pure: the names of the containers are given.

/** A row of disk use: the columns `app_kind`, `app` and `part`. */
export interface AppRef {
	kind: DiskAppKind;
	app: string;
	/** A container of a stack, a unit of neod; empty otherwise. */
	part: string;
}

export interface ContainerName {
	name: string;
	/** The compose project, which is the stack. */
	project: string | null;
	/** A one-off container of neod itself (a backup, an import, a restore): it is part of the panel's row. */
	neod?: true;
}

/** Full container ids (64 hex digits) to what Docker calls them. */
export type ContainerNames = ReadonlyMap<string, ContainerName>;

export const SIGNED_IN_USERS = "Signed-in users";
export const SHORT_TASKS = "Short-lived tasks";
/** The panel's row. */
export const PANEL_APP = "neod";
/** The part of that row for its one-off containers, which Docker names anew at every run. */
export const PANEL_CONTAINERS = "neo-containers";

// the rest rows have no name of their own (`DISK_REST_NAMES` says what the page calls them)
export const REST_ROWS = {
	ended: { kind: "ended", app: "", part: "" },
	host: { kind: "host", app: "", part: "" },
	system: { kind: "system", app: "", part: "" },
} as const satisfies Record<string, AppRef>;

const DOCKER_LEAF = /^(?:system\.slice\/docker-.*\.scope|docker\/.*)$/;
/** Units that `systemd-run` names itself: a new one at every run, so one row for all of them. */
const TRANSIENT = /^run-(?:r[0-9a-f]+|u\d+|p\d+-i\d+)\.(?:service|scope)$/;

/** What is kept of a container Docker lists: `neod` for one without a stack that carries a label of neod's own. */
export function containerName(record: {
	name: string;
	project: string | null;
	labels?: Record<string, string>;
}): ContainerName {
	const { name, project } = record;
	const own =
		!project &&
		Object.keys(record.labels ?? {}).some((key) => key.startsWith("dev.neo."));
	return { name, project, ...(own ? { neod: true as const } : {}) };
}

/** The container id of a cgroup of Docker; null for any other path and for one that names no container (a running build). */
export function dockerScopeId(path: string): string | null {
	const owner = ownerOfScope(path);
	return owner?.kind === "container" ? owner.id : null;
}

function containerApp(id: string, names: ContainerNames): AppRef | null {
	let found = names.get(id);
	if (!found)
		for (const [full, name] of names)
			if (sameContainerId(full, id)) {
				found = name;
				break;
			}
	if (!found) return null;
	if (found.neod)
		return { kind: "panel", app: PANEL_APP, part: PANEL_CONTAINERS };
	return found.project
		? {
				kind: "stack",
				app: cleanName(found.project),
				part: cleanName(found.name),
			}
		: { kind: "container", app: cleanName(found.name), part: "" };
}

/** neod's own unit: the part inside the panel's row. A new transient unit per run would be a part per run. */
function panelPart(unit: string): string {
	for (const prefix of ["neo-job", "neo-drive"])
		if (unit.startsWith(`${prefix}-`)) return prefix;
	return unit;
}

/**
 * The app of a cgroup path of `DiskCounters`. Null: it has no name of its own (the slices above others, a container Docker does
 * not list, anything but a machine under `machine.slice`), so its bytes stay in the rest of what is above it.
 */
export function appOfGroup(path: string, names: ContainerNames): AppRef | null {
	if (path === "system.slice" || path === "docker") return null;
	if (path === "machine.slice") return null;
	if (path === "user.slice")
		return { kind: "program", app: SIGNED_IN_USERS, part: "" };
	const owner = ownerOfScope(path);
	if (path.startsWith("machine.slice/"))
		return owner?.kind === "vm"
			? { kind: "machine", app: owner.domain, part: "" }
			: null;
	if (DOCKER_LEAF.test(path))
		return owner?.kind === "container" ? containerApp(owner.id, names) : null;
	const leaf = systemdUnescape(path.slice(path.lastIndexOf("/") + 1));
	if (TRANSIENT.test(leaf))
		return { kind: "program", app: SHORT_TASKS, part: "" };
	const unit = cleanName(leaf.replace(/\.service$/, ""));
	// `system-<name>.slice` holds the instances of `<name>@.service`
	const template = /^system-(neo-.+)\.slice$/.exec(unit)?.[1];
	if (template) return { kind: "panel", app: PANEL_APP, part: template };
	if (unit === "neo" || unit.startsWith("neo-"))
		return { kind: "panel", app: PANEL_APP, part: panelPart(unit) };
	return { kind: "program", app: unit, part: "" };
}

import { createHash } from "node:crypto";
import type {
	AptPackage,
	ExposureTier,
	ImageUpdateView,
	MaintenanceTargetKind,
	OverviewRow,
} from "@neo/shared";

/** One target with updates waiting: what a report is about (spec 7.1). */
export interface Group {
	kind: MaintenanceTargetKind;
	/** `host`, the machine uuid, the image reference, or `neo`. */
	ref: string;
	name: string;
	exposure: ExposureTier | null;
	/** Host and VM: the waiting packages. */
	packages: AptPackage[] | null;
	/** Image: what the Overview knows of it. */
	image: ImageUpdateView | null;
	/** neo: the Overview's own words about the upload that waits. */
	neoSummary: string | null;
	updateHash: string;
}

const sha256 = (text: string): string =>
	createHash("sha256").update(text).digest("hex");

/** The lines of an update set, sorted: `pkg@from→to` for packages, `ref@local→remote` for an image. */
function setLines(
	group: Pick<
		Group,
		"kind" | "ref" | "name" | "packages" | "image" | "neoSummary"
	>,
): string[] {
	if (group.packages)
		return group.packages
			.map((p) => `${p.name}@${p.from ?? ""}→${p.to}`)
			.sort();
	if (group.image)
		return [
			`${group.image.ref}@${group.image.localDigest ?? ""}→${group.image.remoteDigest ?? ""}`,
		];
	return [`neo@${group.name}→${group.neoSummary ?? ""}`];
}

/**
 * The update set hash of a group (spec 7.1): sha256 of the sorted lines. The same waiting updates give the same hash, a new
 * version of one package, or a new digest, gives another.
 */
export function updateHash(
	group: Pick<
		Group,
		"kind" | "ref" | "name" | "packages" | "image" | "neoSummary"
	>,
): string {
	return sha256(setLines(group).join("\n"));
}

/**
 * The groups of the Overview: a target with updates waiting that neo can read. A target that is up to date, failed or not
 * covered is not a group (there is nothing to read, or nothing known).
 */
export function groupsFromOverview(rows: OverviewRow[]): Group[] {
	const groups: Group[] = [];
	for (const row of rows) {
		if (row.state !== "updates" && row.state !== "security") continue;
		const base = {
			kind: row.kind,
			ref: row.ref,
			name: row.name,
			exposure: row.exposure,
		};
		let group: Omit<Group, "updateHash"> | null = null;
		if (row.kind === "host" || row.kind === "vm") {
			const packages = Array.isArray(row.updates) ? row.updates : [];
			if (packages.length === 0) continue;
			group = { ...base, packages, image: null, neoSummary: null };
		} else if (row.kind === "image") {
			if (!row.updates || Array.isArray(row.updates)) continue;
			group = { ...base, packages: null, image: row.updates, neoSummary: null };
		} else {
			group = { ...base, packages: null, image: null, neoSummary: row.summary };
		}
		groups.push({ ...group, updateHash: updateHash(group) });
	}
	return groups;
}

/** "neo-host: 12 Debian packages", "immich-server", "neo 0.4.1". The title of a report that has no version to name. */
export function titleOf(group: Group): string {
	if (group.packages) {
		const n = group.packages.length;
		return `${group.name}: ${n} Debian package${n === 1 ? "" : "s"}`;
	}
	if (group.kind === "neo") return `neod ${group.name}`;
	return group.name;
}

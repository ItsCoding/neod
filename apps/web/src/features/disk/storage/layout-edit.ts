import { ShareLabel, type StorageLayout } from "@neo/shared";

/** A role a NAS share can have: neod's share (boxes keep their folders there) or the Home share (the login user's files). */
export type ShareRole = "neod" | "home";

/** The role a share holds in the layout, or null. */
export function roleOf(layout: StorageLayout, share: string): ShareRole | null {
	if (layout.neoShare === share) return "neod";
	if (layout.homeShare === share) return "home";
	return null;
}

/** The other share that holds a role the given share is about to take, or null when none (or the share itself) holds it. */
export function roleHolder(
	layout: StorageLayout,
	role: ShareRole,
	share: string,
): string | null {
	const holder = role === "neod" ? layout.neoShare : layout.homeShare;
	return holder !== null && holder !== share ? holder : null;
}

/**
 * The layout after one share gets a role (or none) and a display name. The role leaves the share that held it, because the two
 * roles are exclusive. An empty name is removed, so the mount name shows again. The box folders stay as they are.
 */
export function nextLayout(
	layout: StorageLayout,
	share: string,
	role: ShareRole | null,
	label: string,
): StorageLayout {
	const labels: StorageLayout["labels"] = { ...layout.labels };
	const name = label.trim();
	if (name === "") delete labels[share];
	else labels[share] = name;

	let neoShare = layout.neoShare === share ? null : layout.neoShare;
	let homeShare = layout.homeShare === share ? null : layout.homeShare;
	if (role === "neod") neoShare = share;
	if (role === "home") homeShare = share;
	return { ...layout, neoShare, homeShare, labels };
}

/** The message under the display name field, or undefined when the name may be saved. An empty name is fine. */
export function labelError(label: string): string | undefined {
	if (label.trim() === "") return undefined;
	const parsed = ShareLabel.safeParse(label);
	return parsed.success
		? undefined
		: "Use up to 40 characters, no tabs or line breaks.";
}

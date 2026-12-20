import type { Machine, VulnTargetKind } from "@neo/shared";
import type { VmStore } from "../maintenance/vm-store.js";
import { NotCoveredError, type RootfsInput } from "./rootfs.js";

/** One thing a scan can look at. */
export interface ScanTarget {
	kind: VulnTargetKind;
	/** `host`, the machine uuid, or the image reference (the same ref the Overview shows). */
	ref: string;
	/** For log lines and messages. */
	name: string;
	/** Images: the local image id to hand to the scanner. */
	imageId?: string;
}

export interface TargetSources {
	/** The machines neo knows (for their names). */
	machines: () => Machine[];
	/** The stored collections of the VMs (their dpkg status is what is scanned). */
	vmStore: Pick<VmStore, "list" | "get" | "dpkgStatus">;
	/** Absent without Docker: no image targets. */
	docker?: {
		/** The image references the stacks use. */
		usedRefs(): Promise<string[]>;
		images(): Promise<
			Array<{ id: string; repoTags: string[]; repoDigests: string[] }>
		>;
	};
	/** The host's own os-release and dpkg status. */
	hostInput: () => Promise<RootfsInput>;
}

/** `nginx`, `library/nginx:latest` and `docker.io/library/nginx:latest` name the same image. */
const norm = (ref: string): string => {
	const noDigest = (ref.split("@")[0] ?? ref)
		.replace(/^docker\.io\//, "")
		.replace(/^library\//, "");
	const slash = noDigest.lastIndexOf("/");
	return noDigest.indexOf(":", slash + 1) !== -1
		? noDigest
		: `${noDigest}:latest`;
};

/** The local image id of a reference: an image that carries the tag. Null when the host has no such image. */
export function imageIdOf(
	ref: string,
	images: Array<{ id: string; repoTags: string[] }>,
): string | null {
	const exact = images.find((i) => i.repoTags.includes(ref));
	if (exact) return exact.id;
	const wanted = norm(ref);
	return (
		images.find((i) => i.repoTags.some((t) => norm(t) === wanted))?.id ?? null
	);
}

/**
 * Everything a full scan covers: the host, every Debian VM whose package list neo holds, and every image a stack runs.
 * A VM that was never collected has nothing to scan yet and is not listed. A VM that is known not to be covered (not Debian,
 * no version number) is listed so that the scan can record why it was not looked at.
 */
export async function listTargets(src: TargetSources): Promise<ScanTarget[]> {
	const out: ScanTarget[] = [{ kind: "host", ref: "host", name: "This host" }];
	const names = new Map(src.machines().map((m) => [m.id, m.name]));
	for (const row of src.vmStore.list()) {
		const name = names.get(row.machineId);
		if (name === undefined) continue; // the machine is gone
		// A VM that is not covered is listed: its scan ends "Not covered: <reason>", which the tab shows.
		if (row.status !== "not-covered" && !src.vmStore.dpkgStatus(row.machineId))
			continue; // never collected
		out.push({ kind: "vm", ref: row.machineId, name });
	}
	if (src.docker) {
		const images = await src.docker.images();
		for (const ref of await src.docker.usedRefs()) {
			const id = imageIdOf(ref, images);
			out.push({
				kind: "image",
				ref,
				name: ref,
				...(id ? { imageId: id } : {}),
			});
		}
	}
	return out;
}

/** The input of the rootfs folder for a host or VM target; NotCoveredError says why there is none. */
export async function rootfsInputOf(
	src: TargetSources,
	target: ScanTarget,
): Promise<RootfsInput> {
	if (target.kind === "host") return src.hostInput();
	if (target.kind === "vm") {
		const row = src.vmStore.get(target.ref);
		const dpkgStatus = src.vmStore.dpkgStatus(target.ref);
		if (!row || row.status === "not-covered")
			throw new NotCoveredError(row?.reason ?? "this machine is not covered");
		if (!dpkgStatus || !row.osRelease)
			throw new NotCoveredError("its package list has not been collected yet");
		return { osRelease: row.osRelease, dpkgStatus };
	}
	throw new NotCoveredError("an image is not scanned as a folder");
}

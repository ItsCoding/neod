import type {
	AptPackage,
	FixState,
	VulnFinding,
	VulnImageCheck,
	VulnTargetKind,
} from "@neo/shared";
import { compareDebianVersions } from "./debver.js";

export interface FixContext {
	/** Host and VM: the updates waiting in the target (the host's last apt check, or the VM's last collection). */
	aptCandidates: readonly AptPackage[] | null;
	/** Image: the registry says a newer digest is waiting, and which one. Null when nothing is known or nothing is waiting. */
	imageUpdate: { available: boolean; remoteDigest: string | null } | null;
	/** Image: what "Check new image" found for the remote digest, if it was run. */
	imageCheck: VulnImageCheck | null;
	/** Image: the id of the image the findings come from; a check made against another image does not count. */
	localImageId?: string | null;
	/** Image: the reference needs a registry login (such images are not checked before they are pulled). */
	needsLogin?: boolean;
}

/** Trivy lists several fixed versions when more than one release branch has the fix: "1.2.3, 2.0.1". */
export function fixedVersions(fixed: string): string[] {
	return fixed
		.split(",")
		.map((v) => v.trim())
		.filter((v) => v !== "");
}

/**
 * Where the fix of one finding is (spec section 6.5). The Fix button runs the target's normal update, never a single
 * package, so "waiting" means the candidate of the waiting updates has reached the fixed version.
 */
export function fixState(
	target: { kind: VulnTargetKind },
	finding: Pick<VulnFinding, "pkg" | "fixed" | "status" | "cve"> &
		Partial<Pick<VulnFinding, "installed">>,
	ctx: FixContext,
): FixState {
	if (target.kind === "image") return imageFix(finding, ctx);

	const fixed = finding.fixed ? fixedVersions(finding.fixed) : [];
	if (fixed.length === 0) return { kind: "none", status: finding.status };

	const waiting = ctx.aptCandidates ?? [];
	const candidate = waiting.find((p) => p.name === finding.pkg);
	if (candidate) {
		// The fixed version is at most the candidate: installing the waiting updates reaches it. When several release
		// branches are fixed, only the branch of the installed version counts: the smallest fixed version that is not
		// below the installed one is the fix for this package, and the candidate must have reached that one.
		const installed = finding.installed;
		const ofBranch =
			installed === undefined
				? fixed
				: fixed.filter((f) => compareDebianVersions(f, installed) >= 0);
		const pool = (ofBranch.length > 0 ? ofBranch : fixed).sort(
			compareDebianVersions,
		);
		const smallest = pool[0];
		const reached =
			installed === undefined
				? pool.filter((f) => compareDebianVersions(f, candidate.to) <= 0).pop()
				: smallest !== undefined &&
						compareDebianVersions(smallest, candidate.to) <= 0
					? smallest
					: undefined;
		if (reached !== undefined)
			return {
				kind: "apt-waiting",
				fixedIn: reached,
				candidate: candidate.to,
				waiting: waiting.length,
				restarts: candidate.restarts,
			};
	}
	return { kind: "upstream-only", fixedIn: fixed.join(", ") };
}

function imageFix(
	finding: Pick<VulnFinding, "cve">,
	ctx: FixContext,
): FixState {
	const update = ctx.imageUpdate;
	if (!update?.available || !update.remoteDigest) return { kind: "image-none" };
	const check = ctx.imageCheck;
	const usable =
		check !== null &&
		check.remoteDigest === update.remoteDigest &&
		(check.localDigest === null ||
			ctx.localImageId === undefined ||
			ctx.localImageId === null ||
			check.localDigest === ctx.localImageId);
	if (usable && check) {
		if (check.fixes.includes(finding.cve))
			return {
				kind: "image-fixed",
				remoteDigest: check.remoteDigest,
				checkedAt: check.checkedAt,
			};
		if (check.stillAffected.includes(finding.cve))
			return {
				kind: "image-still",
				remoteDigest: check.remoteDigest,
				checkedAt: check.checkedAt,
			};
		// the id was found after the check was made: nothing is known about it in the new image
	}
	if (ctx.needsLogin) return { kind: "image-private" };
	return { kind: "image-unchecked", remoteDigest: update.remoteDigest };
}

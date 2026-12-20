import { DockerImageRef, NeoError } from "@neo/shared";
import { z } from "zod";
import type { VulnStore } from "../../vulns/store.js";
import type { Trivy } from "../../vulns/trivy.js";
import { osGap, osRecognised } from "../../vulns/trivy-json.js";
import { defineJob } from "../service.js";

export const VulnImageCheckParams = z.strictObject({
	ref: DockerImageRef,
	/** The digest the registry says the tag points to now (`image_update.remoteDigest`). */
	digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type VulnImageCheckParams = z.infer<typeof VulnImageCheckParams>;

export interface VulnImageCheckDeps {
	trivy: Pick<Trivy, "scanRemote">;
	store: VulnStore;
	clock: () => number;
	/** The digest of the image this host has for the reference, null when it has none. */
	localDigest: (ref: string) => Promise<string | null>;
	/** Whether the reference needs a login: those images are not checked before they are pulled (spec section 3). */
	needsLogin: (ref: string) => boolean;
}

/**
 * "Check new image": scans the image the registry has now, by digest, straight from the registry, and compares it with what
 * the scan of the local image found. `fixes` are the ids the local image has and the new one has not. The result is stored
 * per remote digest. It reaches the network and runs on request only.
 */
export function createVulnImageCheckJob(getDeps: () => VulnImageCheckDeps) {
	return defineJob({
		kind: "vuln.image.check",
		params: VulnImageCheckParams,
		inProcess: true,
		steps: () => ["Scan the new image", "Compare"],
		target: (p) => p.ref,
		run: async (ctx) => {
			const deps = getDeps();
			const { ref, digest } = ctx.params;
			if (deps.needsLogin(ref))
				throw new NeoError(
					"INVALID",
					"This image needs a registry login; it cannot be checked before it is pulled",
				);
			ctx.step(0, "running");
			ctx.progress(null, `Scanning ${ref} at ${digest.slice(0, 19)}`);
			ctx.log(`Scanning the registry's ${ref} (${digest}) without pulling it`);
			const remote = await deps.trivy.scanRemote(ref, digest, ctx.signal);

			const local = deps.store.list({
				targetKind: "image",
				targetRef: ref,
				showIgnored: true,
			});
			// A report in which the scanner recognised no operating system lists no OS findings, whatever the image holds. Read as
			// "fixed", it would send the owner to an update on false grounds (spec section 10: unknown is never shown as clean).
			// The local findings count as OS findings unless the scan that stored them saw no operating system either.
			const localOs = deps.store.lastOkEntry({ kind: "image", ref })?.os;
			const localHasOs = local.length > 0 && localOs !== null;
			if (localHasOs && !osRecognised(remote)) {
				ctx.step(0, "failed");
				throw new NeoError(
					"UNAVAILABLE",
					"The scanner did not recognise the operating system of the new image, so its report says nothing about the findings; the image stays unchecked",
				);
			}
			// The same holds when the scanner did recognise it but logged that it could not judge it (a release newer than the
			// scanner, no package database, no driver) or emitted no OS result: it lists nothing, and nothing would read as fixed.
			const gap = localHasOs ? osGap(remote) : null;
			if (gap) {
				ctx.step(0, "failed");
				throw new NeoError(
					"UNAVAILABLE",
					`The scanner cannot judge the new image: ${gap}; the image stays unchecked until neod's scanner is updated`,
				);
			}
			ctx.step(0, "done");

			ctx.step(1, "running");
			const remoteIds = new Set(remote.findings.map((f) => f.cve));
			const localIds = [...new Set(local.map((f) => f.cve))].sort();
			const fixes = localIds.filter((id) => !remoteIds.has(id));
			const stillAffected = localIds.filter((id) => remoteIds.has(id));
			deps.store.imageCheck.put({
				remoteDigest: digest,
				localDigest: await deps.localDigest(ref),
				checkedAt: deps.clock(),
				fixes,
				stillAffected,
			});
			ctx.step(1, "done");
			ctx.log(
				`${fixes.length} of ${localIds.length} known finding${localIds.length === 1 ? "" : "s"} fixed in the new image, ${stillAffected.length} still there`,
			);
			return { fixes: fixes.length, stillAffected: stillAffected.length };
		},
	});
}

/** The kind as `JOB_KINDS` lists it: the server registers the same kind again with its dependencies (`vulns/service.ts`). */
export const vulnImageCheckJob = createVulnImageCheckJob(() => {
	throw new Error(
		"the image check runs inside neo-server, with Maintenance wired in",
	);
});

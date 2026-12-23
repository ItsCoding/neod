import {
	type LockoutCheckResult,
	pinnedImageOk,
	unlockBuildFailure,
} from "@neo/shared";
import type { PrebootHost } from "./service.js";

// The lockout check of a preboot host (statelock/lockout.ts shows the same Home item). The bind lock's questions are about sshd and the
// lock page on the readable root. Here the unlock environment is a separate initramfs, so the questions are: does the image of the kernel
// that boots next pass `neo-preboot check`, and does at least one ssh key feed it. (The lock page's certificate and the other allow-list
// pieces are part of that check.) Only facts of `preboot.status` are used: no key, no path.

export function prebootLockoutCheck(
	host: Pick<PrebootHost, "status">,
): () => Promise<LockoutCheckResult> {
	return async () => {
		const s = await host.status({ fresh: true });
		const problems: string[] = [];
		if (s.broken !== null)
			problems.push(
				"the encryption settings (/etc/neo/preboot.conf) cannot be read, so the unlock environment cannot be checked: do not reboot",
			);
		else {
			if (!pinnedImageOk(s.pinnedKernel, s.initramfs))
				problems.push(
					"the unlock environment of the kernel that boots next is not complete, so after a reboot the host would wait for a keyboard: run sudo neo-preboot refresh --now",
				);
			const failed = unlockBuildFailure(s.initramfs);
			if (failed !== null)
				problems.push(
					`building the unlock environment failed (${failed}), so the image in use no longer matches this system: repair that and run sudo neo-preboot refresh --now`,
				);
			if (s.sshLogins < 1)
				problems.push(
					"no ssh key feeds the unlock environment, so ssh on port 2222 cannot open the disk after a reboot: run sudo neo-preboot prepare",
				);
		}
		return { problems };
	};
}

import {
	type AttentionItem,
	type EncryptionStatus,
	isUnreadableSplitCheck,
	pinnedImageOk,
	UNREADABLE_FILE_REMEDY,
	unlockBuildFailure,
} from "@neo/shared";
import { OUTDATED_IMAGE_WARNING, pinnedImageOnlyOutdated } from "./guard.js";

// Home's items for preboot disk encryption. They come from the last `preboot.status` answer of the helper (the PrebootHost service reads
// it every minute), so this is a plain function of that answer. The levels are warn and error only (the Home schema has no "info"):
// the progress of an encryption pass is a warn that goes away when the pass is done.

const HREF = "/settings/sign-in#encryption";
/** Where the card is, for the sentences that send the owner to it. */
const CARD = "the Encryption card (Settings > Sign-in security)";
/** The longest detail Home takes (`AttentionItem`): the commands stand at the end of a detail and must not be cut. */
const DETAIL_MAX = 1000;

const minutes = (seconds: number): string => {
	const m = Math.ceil(seconds / 60);
	if (m < 1) return "less than a minute";
	if (m < 90) return `about ${m} min`;
	const h = Math.round(m / 60);
	return `about ${h} h`;
};

/** The missing items of the kernel that boots next, as one sentence fragment ("dropbear, the TLS key"), at most three. */
function missingOf(status: EncryptionStatus): string {
	const mine = status.initramfs.find((c) => c.kernel === status.pinnedKernel);
	if (!mine || mine.missing.length === 0) return "";
	const shown = mine.missing.slice(0, 3).join("; ");
	const more = mine.missing.length - 3;
	return ` Missing: ${shown}${more > 0 ? ` (+${more} more)` : ""}.`;
}

/** The armed request, the refusal with its reason and the unfinished split of /boot: with or without a preboot.conf. */
function inplaceItems(status: EncryptionStatus): AttentionItem[] {
	const items: AttentionItem[] = [];
	if (status.inplaceStep === "encrypt-requested") {
		items.push({
			id: "preboot-request-armed",
			level: "warn",
			title: "The system disk will be encrypted at the next reboot",
			detail:
				"The request is armed. At the next reboot the host stops at the unlock page and waits for a new password; nothing starts without it. Do not reboot unless you want that now.",
			href: HREF,
		});
	}
	// The split asks for no password: its reboot shrinks the root file system by itself, so it must not be described as waiting.
	if (status.inplaceStep === "split-requested") {
		items.push({
			id: "preboot-split-armed",
			level: "warn",
			title: "The boot partition will be split at the next reboot",
			detail:
				"The request is armed. At the next reboot the host makes the root file system smaller and splits /boot. It needs no password, takes a few minutes and must not be interrupted. Do not reboot unless you want that now.",
			href: HREF,
		});
	}
	if (
		status.inplaceStep === "encrypt-refused" ||
		status.inplaceStep === "split-refused"
	) {
		items.push({
			id: "preboot-inplace-refused",
			level: "warn",
			title: "Encrypting the system disk was refused; the host boots as before",
			detail: `${
				status.inplaceReason ?? "The step record gives no reason."
			} Nothing was encrypted. Open ${CARD} for what to do next.`.slice(
				0,
				DETAIL_MAX,
			),
			href: HREF,
		});
	}
	const bootSplit = status.initramfs.find((c) => c.kernel === "boot-split");
	if (bootSplit && isUnreadableSplitCheck(bootSplit)) {
		// a file that cannot be read, not a split that is unfinished: the remedy of the split would be a dead end
		items.push({
			id: "preboot-boot-split",
			level: "error",
			title: "A file of the in-place encryption cannot be read",
			detail:
				`${bootSplit.missing[0] ?? "A file of the in-place steps cannot be read"}. ${UNREADABLE_FILE_REMEDY}`.slice(
					0,
					DETAIL_MAX,
				),
			href: HREF,
		});
	} else if (bootSplit && !bootSplit.ok) {
		items.push({
			id: "preboot-boot-split",
			level: "error",
			title: "The boot partition split is not finished",
			detail:
				`${bootSplit.missing.slice(0, 2).join("; ") || "The split of /boot did not complete."} Do not reboot until it is finished: run sudo neo-preboot inplace finish.`.slice(
					0,
					DETAIL_MAX,
				),
			href: HREF,
		});
	}
	return items;
}

export function prebootAttention(
	status: EncryptionStatus | null,
): AttentionItem[] {
	if (!status) return [];
	// Before there is a preboot.conf (an in-place encryption that is only armed, or whose /boot split is not finished) the host is not
	// encrypted, but these states are still news: they are the ones that decide what the next reboot does.
	if (!status.configured) return inplaceItems(status);
	const items: AttentionItem[] = [];
	if (status.broken !== null) {
		items.push({
			id: "preboot-config-broken",
			level: "error",
			title: "The encryption settings of this host cannot be read",
			detail: `${status.broken}. The host is treated as encrypted. Do not reboot until /etc/neo/preboot.conf is fixed.`,
			href: HREF,
		});
		return items;
	}
	// an image that is only outdated is not "incomplete": the failed build (its cause) is said, or else that it is outdated
	const outdated = pinnedImageOnlyOutdated(
		status.pinnedKernel,
		status.initramfs,
	);
	const incomplete =
		!outdated && !pinnedImageOk(status.pinnedKernel, status.initramfs);
	if (incomplete) {
		items.push({
			id: "preboot-incomplete",
			level: "error",
			title: "The unlock environment is incomplete: do not reboot",
			detail: `${
				status.pinnedKernel === null
					? "No kernel with a checked unlock environment is set to boot next."
					: `The kernel that boots next (${status.pinnedKernel}) has no complete unlock environment.`
			}${missingOf(status)} A reboot now would need a keyboard at the box. Press Rebuild now on ${CARD}, or run sudo neo-preboot refresh --now.`.slice(
				0,
				DETAIL_MAX,
			),
			href: HREF,
		});
	}
	const failed = unlockBuildFailure(status.initramfs);
	if (outdated && failed === null) {
		items.push({
			id: "preboot-incomplete",
			level: "error",
			title: "The unlock environment is outdated: do not reboot",
			detail:
				`The kernel that boots next (${status.pinnedKernel}) has an unlock environment that was not rebuilt after its inputs changed: it may still hold what was taken away, such as a removed ssh key. A reboot is held back. Press Rebuild now on ${CARD}, or run sudo neo-preboot refresh --now.`.slice(
					0,
					DETAIL_MAX,
				),
			href: HREF,
		});
	}
	if (failed !== null && !incomplete) {
		items.push({
			id: "preboot-build-failed",
			level: "error",
			title: "The unlock environment is not rebuilt: do not reboot",
			detail:
				`Reason: ${failed}. ${outdated ? `${OUTDATED_IMAGE_WARNING}. ` : ""}A reboot is held back until every image is built and passes its check. If something failed, repair it, then press Rebuild now on ${CARD} or run sudo neo-preboot refresh --now.`.slice(
					0,
					DETAIL_MAX,
				),
			href: HREF,
		});
	}
	const re = status.reencrypt;
	if (re && (re.state === "running" || re.state === "paused")) {
		const percent =
			re.bytesTotal > 0
				? Math.min(99, Math.floor((100 * re.bytesDone) / re.bytesTotal))
				: 0;
		items.push({
			id: "preboot-reencrypt",
			level: "warn",
			title:
				re.state === "paused"
					? `Encrypting the system disk is paused at ${percent} %`
					: `Encrypting the system disk: ${percent} %${re.etaSeconds === null ? "" : `, ${minutes(re.etaSeconds)} left`}`,
			detail:
				"The disk stays usable while it is encrypted. Do not switch the host off unless you have to; the pass picks up where it stopped.",
			href: HREF,
		});
	} else if (re?.state === "failed") {
		items.push({
			id: "preboot-reencrypt-failed",
			level: "error",
			title: "Encrypting the system disk stopped with an error",
			detail: `Part of the disk may not be encrypted yet. Open ${CARD} for what to do next.`,
			href: HREF,
		});
	}
	// In place: the pass is over (the header shows no online re-encryption) but no recovery key was made, because the password was gone from
	// memory before the finish (a restart in between). The disk is encrypted; the key can only be made with the password.
	const passRunning = re?.state === "running" || re?.state === "paused";
	// The header must be readable: with no dump nobody knows whether the pass is over, and the card says the device is unknown.
	if (
		status.layout === "inplace" &&
		status.device !== null &&
		!status.reencryptOnline &&
		!passRunning &&
		!status.recoveryKeyPresent
	) {
		items.push({
			id: "preboot-no-recovery-key",
			level: "error",
			title: "The disk is encrypted but has no recovery key",
			detail:
				"The encryption has ended, but the recovery key could not be made because the password was gone from memory. Without it a lost password means a lost disk. Run sudo neo-unlock passwd --recovery-key on the host (it asks for the password, makes the key and a header backup).",
			href: HREF,
		});
	}
	items.push(...inplaceItems(status));
	if (status.recoveryKeyUnseen) {
		items.push({
			id: "preboot-recovery-key-unseen",
			level: "warn",
			title: "Write down the recovery key",
			detail:
				"The recovery key opens the disk if the password is lost, and it has not been shown to you yet. Run sudo neo-unlock recovery-kit on the host and keep the printout safe.",
			href: HREF,
		});
	}
	return items;
}

import {
	DRIVES_MEDIA_ROOT,
	type Drive,
	type DriveFs,
	type DrivePartition,
	refusalMessage,
} from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useToast } from "@/components/ui/toast";
import { useAccess } from "@/features/access/useAccess";
import { isConfirmCancelled } from "@/lib/errors";
import { DRIVES_KEY } from "./queries";

// What the owner can do to a drive, as the page offers it. The helper judges every call again as root, so these rules only choose
// which buttons to show; a button that should not have been there ends in the helper's refusal, shown as a message.

/** A mount that neo made: a folder of its own below the media folder. */
export const isNeoMount = (mountpoint: string): boolean =>
	mountpoint.startsWith(`${DRIVES_MEDIA_ROOT}/`);

/** The file systems neo can mount (the same list as the helper's). */
const MOUNTABLE = new Set([
	"ext2",
	"ext3",
	"ext4",
	"xfs",
	"btrfs",
	"vfat",
	"exfat",
]);
export const canMountType = (fsType: string | null): boolean =>
	fsType !== null && MOUNTABLE.has(fsType);

/**
 * A removable drive that nothing but neo's own mounts holds: it can be mounted, unmounted and ejected. (A write protection does not
 * stop it: it is mounted read only.)
 */
export function canHandle(drive: Drive): boolean {
	if (!drive.removable || drive.sizeBytes <= 0) return false;
	const plain = (uses: readonly string[]) => uses.every((u) => u === "mounted");
	return (
		plain(drive.use) &&
		drive.partitions.every(
			(p) => plain(p.use) && p.mountpoints.every(isNeoMount),
		)
	);
}

/** Where neo mounted a partition, if it did. */
export const neoMountOf = (p: DrivePartition): string | undefined =>
	p.mountpoints.find(isNeoMount);

/** "exFAT": what the owner reads. */
export const FS_NAME: Record<DriveFs, string> = {
	ext4: "ext4",
	exfat: "exFAT",
	vfat: "FAT32",
};

export const FS_HELP: Record<DriveFs, string> = {
	ext4: "For Linux and neod. Not read by Windows or macOS.",
	exfat: "Windows, macOS and Linux. Large files are fine.",
	vfat: "Works everywhere. A file can be at most 4 GB.",
};

/** The packages that give the file systems their tools, for the sentence that says why one is missing. */
export const FS_PACKAGE: Record<DriveFs, string> = {
	ext4: "e2fsprogs",
	exfat: "exfatprogs",
	vfat: "dosfstools",
};

/** The file systems the host can make; a list without the field (an older helper) is ext4 only. */
export const formatsOf = (
	formats: readonly DriveFs[] | undefined,
): readonly DriveFs[] => formats ?? ["ext4"];

/**
 * Why this network may not change a drive, or null: the drive operations follow the Settings row of the access policy (the server's
 * map puts `disk.drive.*` there), and `view` or `hidden` there refuses them with this sentence. Outside the access provider, or
 * while the server has not said, nothing is blocked (the server judges every call anyway).
 */
export function useDriveBlocked(): string | null {
	const access = useAccess();
	const level = access?.levels?.settings;
	if (!access?.network || (level !== "view" && level !== "hidden")) return null;
	return refusalMessage("settings", access.network, level);
}

/** The props of a drive button: disabled while a call runs, and with the policy's reason where the Settings row is view only. */
export function lock(runner: Pick<DriveRunner, "busy" | "blocked">): {
	disabled: boolean;
	disabledReason?: string;
} {
	return {
		disabled: runner.busy !== null || runner.blocked !== null,
		...(runner.blocked !== null && { disabledReason: runner.blocked }),
	};
}

/** Calls that change a drive: one at a time per page, a busy toast while it runs, a result toast after, the lists read again. */
export function useDriveRunner() {
	const queryClient = useQueryClient();
	const toast = useToast();
	const blocked = useDriveBlocked();
	const [busy, setBusy] = useState<string | null>(null);

	const refresh = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: DRIVES_KEY }),
			// A mounted drive is a place of the file browser while it is mounted.
			queryClient.invalidateQueries({ queryKey: ["files"] }),
		]);

	/** Runs `call` under the key `key`; returns whether it worked. A cancelled sign-in is not a failure and shows nothing. */
	const run = async <T>(
		key: string,
		text: { busy: string; failed: string; done: (result: T) => string },
		call: () => Promise<T>,
	): Promise<boolean> => {
		if (busy !== null) return false;
		setBusy(key);
		const handle = toast(text.busy, { kind: "busy" });
		try {
			const result = await call();
			handle.update(text.done(result), { kind: "success", duration: 4000 });
			return true;
		} catch (cause) {
			handle.dismiss();
			if (!isConfirmCancelled(cause)) toast.error(text.failed, cause);
			return false;
		} finally {
			setBusy(null);
			await refresh();
		}
	};

	return { busy, blocked, run, refresh };
}
export type DriveRunner = ReturnType<typeof useDriveRunner>;

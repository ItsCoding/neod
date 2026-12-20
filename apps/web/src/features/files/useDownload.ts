import { useCallback } from "react";
import { useToast } from "@/components/ui/toast";
import { errorText } from "@/features/settings/format";
import { formatBytes } from "@/lib/format";
import { useFilesApi } from "./client";
import { archiveUrl, downloadUrl } from "./paths";

export function startDownload(href: string) {
	const link = document.createElement("a");
	link.href = href;
	link.download = "";
	link.rel = "noopener";
	document.body.appendChild(link);
	link.click();
	link.remove();
}

/**
 * Starts a download. The file is looked at first through the tRPC gate, so a login that is too old (the re-auth
 * dialog), a missing file or a refused permission is said here instead of landing as a failed download in the browser;
 * then the browser fetches `/api/files/download` itself, which streams the file to disk without holding it in memory.
 */
export function useDownload() {
	const api = useFilesApi();
	const toast = useToast();
	return useCallback(
		async (path: string) => {
			try {
				await api.stat(path);
			} catch (error) {
				toast(errorText(error), { kind: "error" });
				return;
			}
			startDownload(downloadUrl(path, api.where));
		},
		[api, toast],
	);
}

/** What a toast says about a zip that is about to start: its size, and what was left out. */
export function archiveNote(plan: {
	name: string;
	entries: number;
	size: number;
	skipped: {
		links: number;
		special: number;
		mounts: number;
		unreadable: number;
	};
}): string {
	const parts = [
		`${plan.name}: ${plan.entries.toLocaleString()} items, ${formatBytes(plan.size)}`,
	];
	const left: string[] = [];
	if (plan.skipped.links > 0)
		left.push(
			`${plan.skipped.links} ${plan.skipped.links === 1 ? "link" : "links"}`,
		);
	if (plan.skipped.special > 0) left.push(`${plan.skipped.special} special`);
	if (plan.skipped.mounts > 0)
		left.push(
			`${plan.skipped.mounts} other file ${plan.skipped.mounts === 1 ? "system" : "systems"}`,
		);
	if (plan.skipped.unreadable > 0)
		left.push(`${plan.skipped.unreadable} unreadable`);
	if (left.length > 0) parts.push(`left out: ${left.join(", ")}`);
	return parts.join("; ");
}

/**
 * Downloads some entries of a folder as one zip. The server plans it first (a refusal such as "too many items" or a
 * permission problem is said here, and so is what is left out: links are never followed), then the browser opens the
 * ticket's link, which streams the zip with its length announced. A zip can be large and the browser shows nothing until
 * its first bytes arrive, so one toast follows the whole start: "Preparing", the planned size, and the end of it.
 */
export function useArchiveDownload() {
	const api = useFilesApi();
	const toast = useToast();
	return useCallback(
		async (dir: string, names: string[]) => {
			const busy = toast(
				names.length === 1
					? `Preparing a zip of ${names[0]}…`
					: `Preparing a zip of ${names.length.toLocaleString()} items…`,
				{ kind: "busy" },
			);
			try {
				const plan = await api.archivePrepare(dir, names);
				const note = archiveNote(plan);
				busy.update(`${note}. Starting the download…`, { kind: "busy" });
				startDownload(archiveUrl(plan.ticket));
				const left =
					plan.skipped.links +
					plan.skipped.special +
					plan.skipped.mounts +
					plan.skipped.unreadable;
				busy.update(`Download started: ${note}`, {
					kind: left > 0 ? "warn" : "success",
				});
			} catch (error) {
				busy.dismiss();
				toast.error("Could not prepare the zip", error);
			}
		},
		[api, toast],
	);
}

import { formatBytes } from "@/lib/format";

/** Bytes as the Disk app writes them: the one byte formatter (`lib/format`, decimal units: "812 GB", "1.4 TB", "34 MB"). */
export const formatSize = formatBytes;

/** A change in size with its sign: "+12 GB", "-3.4 GB". */
export function formatDelta(bytes: number): string {
	if (bytes === 0) return "0 B";
	return `${bytes > 0 ? "+" : "-"}${formatSize(Math.abs(bytes))}`;
}

/** How full a file system is: the colour of its bar (spec 4: above 85 % warn, above 95 % error). */
export function usageKind(percent: number): "ok" | "warn" | "bad" {
	if (percent > 95) return "bad";
	if (percent > 85) return "warn";
	return "ok";
}

/** A share of the whole as "12 %" ("< 1 %" for a sliver). */
export function formatShare(part: number, whole: number): string {
	if (whole <= 0 || part <= 0) return "0 %";
	const share = (part / whole) * 100;
	return share < 1 ? "< 1 %" : `${Math.round(share)} %`;
}

/**
 * What a file system uses that the scan did not find: used space minus the scan's total, never negative, and 0 when it is too
 * small to matter (under 1 GiB and under 1 % of what is used: the file system's own overhead is always a little).
 */
export function notCounted(usedBytes: number, scanDisk: number): number {
	const gap = Math.max(0, usedBytes - scanDisk);
	return gap >= 1024 ** 3 || gap >= usedBytes * 0.01 ? gap : 0;
}

/** The size of a sparse file as the list shows it: "128 GB, 48 GB on disk"; the plain size when both are alike. */
export function sizeText(disk: number, size: number): string {
	// a sparse file is clearly smaller on disk than it claims to be (a few percent is block rounding)
	if (size > disk * 1.1 && size - disk > 1024 * 1024)
		return `${formatSize(size)}, ${formatSize(disk)} on disk`;
	return formatSize(disk);
}

/** Files serves neo's own roots; `/home` and `/root` are closed to it (its units run with ProtectHome), so no link opens them. */
export function filesCanOpen(path: string): boolean {
	return !["/home", "/root"].some(
		(p) => path === p || path.startsWith(`${p}/`),
	);
}

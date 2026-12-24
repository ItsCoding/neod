const UNITS = ["B", "kB", "MB", "GB", "TB", "PB"] as const;

/**
 * How much was written or read, as the drive pages say it: "0 GB", "under 0.1 GB", "3.4 GB", "200 GB", "41.3 TB" (GB up to
 * three digits with one decimal below 100, TB with one decimal). Unlike `formatSize` it keeps GB as the smallest unit and the
 * decimal of a large number of TB.
 */
export function formatWritten(bytes: number): string {
	const gb = Math.max(0, bytes) / 1e9;
	if (gb === 0) return "0 GB";
	if (gb < 0.1) return "under 0.1 GB";
	if (gb >= 999.5) return `${String(Number((gb / 1000).toFixed(1)))} TB`;
	return `${String(gb >= 99.95 ? Math.round(gb) : Number(gb.toFixed(1)))} GB`;
}

/**
 * The one way a size reads, in the web app and in the server's sentences shown there: "0 B", "200 MB", "1.5 GB", "24 GB"
 * (base 1000, one decimal below 10).
 */
export function formatSize(bytes: number): string {
	let value = Math.max(0, bytes);
	let i = 0;
	while (value >= 999.5 && i < UNITS.length - 1) {
		value /= 1000;
		i += 1;
	}
	if (i === 0 || value >= 9.95) return `${Math.round(value)} ${UNITS[i]}`;
	return `${String(Number(value.toFixed(1)))} ${UNITS[i]}`;
}

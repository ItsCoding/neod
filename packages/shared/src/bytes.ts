const UNITS = ["B", "kB", "MB", "GB", "TB", "PB"] as const;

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

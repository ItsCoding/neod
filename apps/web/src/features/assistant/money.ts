// Money as the Assistant shows it. The server meters in micro-dollars (rounded up per model call); the page shows dollars.

export const MICROS_PER_USD = 1_000_000;

export const usdToMicros = (usd: number): number =>
	Math.round(usd * MICROS_PER_USD);

/** "$0.41". A cost under one cent is "<$0.01" (never a misleading "$0.00" once something was spent). */
export function formatMicros(micros: number): string {
	if (micros <= 0) return "$0.00";
	if (micros < 10_000) return "<$0.01";
	return `$${(micros / MICROS_PER_USD).toFixed(2)}`;
}

/** A threshold in dollars as the banners write it: "$5" or "$7.50". */
export function formatUsd(usd: number): string {
	return Number.isInteger(usd) ? `$${usd}` : `$${usd.toFixed(2)}`;
}

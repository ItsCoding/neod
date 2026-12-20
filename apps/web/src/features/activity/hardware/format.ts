import { formatDateTime, formatTime } from "@/lib/format";

/** "12.3 W", "-" for a value that is not there. */
export function watts(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} W`;
}

/** "4.0 GHz" from 1 GHz up, "800 MHz" below. */
export function mhz(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return value >= 1000
		? `${(value / 1000).toFixed(1)} GHz`
		: `${Math.round(value)} MHz`;
}

export function celsius(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return `${Math.round(value)} °C`;
}

export function pct(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} %`;
}

/** A count per second: "0.3 /s", "120 /s". */
export function perSecond(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} /s`;
}

export function count(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return Math.round(value).toLocaleString("en-US");
}

export function millis(value: number | null | undefined): string {
	if (value == null || !Number.isFinite(value)) return "-";
	return `${value < 10 ? value.toFixed(1) : Math.round(value)} ms`;
}

/** Energy: 4 decimals while tiny (a few minutes of a small CPU), 3 below 1 kWh, 2 above. */
export function kwh(value: number): string {
	const digits = value < 0.01 ? 4 : value < 1 ? 3 : 2;
	return `${value.toFixed(digits)} kWh`;
}

/** An amount of money with its currency label, two decimals ("0.04 EUR"); tiny amounts keep four so they do not read as zero. */
export function money(value: number, currency: string): string {
	return `${value < 0.01 && value > 0 ? value.toFixed(4) : value.toFixed(2)} ${currency}`;
}

/** The price as typed to the owner: up to four decimals without trailing zeros ("0.30"). */
export function price(value: number): string {
	const [whole = "0", fraction = ""] = String(Number(value.toFixed(4))).split(
		".",
	);
	return `${whole}.${fraction.padEnd(2, "0")}`;
}

/** When an energy count starts: a clock time for a day or less, with the date for longer ranges. */
export function sinceText(
	at: number,
	range: "live" | "1h" | "24h" | "7d" | "30d",
	timeZone?: string,
): string {
	if (range === "7d" || range === "30d") return formatDateTime(at, timeZone);
	return formatTime(at, timeZone);
}

/** Clock time with seconds for the live range, with minutes only for saved ranges (see `activity/format.clock`). */
export function clockSeconds(at: number, timeZone?: string): string {
	return formatTime(at, timeZone, true);
}

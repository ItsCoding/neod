import { ResourceName } from "@neo/shared";

export const KEY_NAME_HINT =
	"Use lowercase letters, digits, dots, dashes and underscores, starting with a letter or digit (at most 63 characters, no “..”).";

/** The vault name rules of the server (`ResourceName` in @neo/shared), checked before the request. */
export function keyNameError(name: string) {
	return ResourceName.safeParse(name).success ? undefined : KEY_NAME_HINT;
}

/** `SHA256:` fingerprint shortened for a table cell; the full value stays in the title attribute. */
export function shortFingerprint(fingerprint: string) {
	return `${fingerprint.slice(0, 15)}…${fingerprint.slice(-4)}`;
}

const RELATIVE = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
	["day", 86_400],
	["hour", 3_600],
	["minute", 60],
];

/** "3 hours ago" for a UTC epoch ms timestamp. */
export function timeAgo(at: number, now = Date.now()) {
	const seconds = Math.round((at - now) / 1000);
	for (const [unit, size] of UNITS) {
		if (Math.abs(seconds) >= size) {
			return RELATIVE.format(Math.round(seconds / size), unit);
		}
	}
	return "just now";
}

export { errorText } from "@/lib/errors";

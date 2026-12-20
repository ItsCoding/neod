import type { DeviceInfo, DeviceKind } from "@neo/shared";
import { DESKTOP_QUERY } from "@/lib/hooks";

const STORAGE_KEY = "neo-device-id";
const UUID =
	/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** The uuid that names this browser to the server; kept in localStorage so a reload is the same device. */
export function deviceId() {
	const stored = localStorage.getItem(STORAGE_KEY);
	if (stored && UUID.test(stored)) return stored;
	const id = crypto.randomUUID();
	localStorage.setItem(STORAGE_KEY, id);
	return id;
}

/** Order matters: Edge, Opera and Chrome on iOS also say "Safari" or "Chrome". */
const BROWSERS: [RegExp, string][] = [
	[/Edg(e|A|iOS)?\//, "Edge"],
	[/OPR\/|Opera/, "Opera"],
	[/Firefox\/|FxiOS\//, "Firefox"],
	[/Chrome\/|CriOS\//, "Chrome"],
	[/Safari\//, "Safari"],
];

export const browserName = (ua: string) =>
	BROWSERS.find(([pattern]) => pattern.test(ua))?.[1] ?? "Browser";

export const deviceKind = (): DeviceKind =>
	(window.matchMedia?.(DESKTOP_QUERY).matches ?? true) ? "desktop" : "phone";

export function currentDevice(ua = navigator.userAgent): DeviceInfo {
	const kind = deviceKind();
	return {
		id: deviceId(),
		label: `${kind === "desktop" ? "Desktop" : "Phone"} · ${browserName(ua)}`,
		kind,
	};
}

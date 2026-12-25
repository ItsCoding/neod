import type { GuestView, PersonState } from "@neo/shared";
import type { BadgeKind } from "@/components/ui/badge";
import { formatDate, formatShortDate, formatTime } from "@/lib/format";

export const STATE_BADGE: Record<PersonState, [string, BadgeKind]> = {
	active: ["Active", "success"],
	invited: ["Invited", "info"],
	off: ["Off", "warn"],
	removed: ["Removed", "neutral"],
};

/** A live connection that is already open is not cut: said wherever access is taken away. */
export const HONEST =
	"An open live connection, such as a video stream or a chat, may run on for a while after you switch someone off or take an app away. A guest never gets into neod itself.";

// At a public name behind Cloudflare Access, Cloudflare's list decides: nothing here says that neod ends anything there.

export const honest = (behindAccess?: boolean) =>
	behindAccess
		? `${HONEST} At a public address Cloudflare decides who gets in: taking an app away changes nothing there.`
		: HONEST;

/** Under the toast of a change to who may open what. */
export const worksAt = (behindAccess?: boolean) =>
	behindAccess
		? "At home and over Tailscale, at the next request. At a public address Cloudflare decides."
		: "Works at the next request.";

export const firstName = (name: string) => name.split(/\s+/)[0] || name;

export const initials = (name: string) =>
	name
		.split(/\s+/)
		.map((word) => word[0] ?? "")
		.slice(0, 2)
		.join("")
		.toUpperCase();

/** The short name suggested for a name: its first word, in the letters a short name may hold. */
export function shortFrom(name: string): string {
	const word = name.trim().split(/\s+/)[0] ?? "";
	return word
		.toLowerCase()
		.normalize("NFKD")
		.replace(/[^a-z0-9-]/g, "")
		.replace(/^[^a-z_]+/, "")
		.slice(0, 32);
}

export const count = (n: number, one: string) =>
	`${n} ${n === 1 ? one : `${one}s`}`;

/** The newest thing this guest did: a passkey used, or a sign-in that still stands. */
export function lastSignIn(guest: GuestView): number | null {
	const times = [
		...guest.passkeys.map((k) => k.lastUsedAt ?? 0),
		...guest.sessions.map((s) => s.since),
	].filter((t) => t > 0);
	return times.length > 0 ? Math.max(...times) : null;
}

const day = (at: number) => new Date(at).toDateString();

/** "today, 09:12", "yesterday, 20:40", else the day. */
export function when(at: number, now = Date.now()): string {
	if (day(at) === day(now)) return `today, ${formatTime(at)}`;
	if (day(at) === day(now - 86_400_000)) return `yesterday, ${formatTime(at)}`;
	return formatDate(at);
}

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

export const lastSignInText = (guest: GuestView, now = Date.now()): string => {
	const at = lastSignIn(guest);
	return at === null ? "Never" : capital(when(at, now));
};

/** The short words of the phone's row: "robin · 2 apps · last sign-in today". */
export function compactLine(guest: GuestView, now = Date.now()): string {
	const at = lastSignIn(guest);
	const signed =
		at === null
			? "never signed in"
			: `last sign-in ${
					day(at) === day(now)
						? "today"
						: day(at) === day(now - 86_400_000)
							? "yesterday"
							: formatShortDate(at)
				}`;
	return `${guest.shortName} · ${count(guest.apps.length, "app")} · ${signed}`;
}

export const NETWORK_NAMES: Record<string, string> = {
	lan: "Home network",
	tailscale: "Tailscale",
	internet: "Internet",
};

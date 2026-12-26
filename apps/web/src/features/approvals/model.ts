import type { BrowserAnswer, Network } from "@neo/shared";

/** What the popup says, and when the phone shows a bar in place of a sheet. Pure, so each case is tested. */

/** A countdown, never below 0:00. */
export const mmss = (ms: number) => {
	const total = Math.max(0, Math.ceil(ms / 1000));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

export const leftText = (expiresAt: number, now: number) =>
	mmss(expiresAt - now);

export const NOT_HERE = (here: Network) =>
	here === "internet"
		? "Approving works on your home network or over Tailscale. From here you can only refuse."
		: "Settings is hidden on this network. From here you can only refuse.";

export type Tone = "ok" | "bad" | "warn";
export type Words = { title: string; text: string; tone: Tone };

export const RAN_OUT: Words = {
	title: "This request ran out",
	text: "Nothing was approved. If it was you, sign in again on that browser.",
	tone: "warn",
};
export const TOO_MANY: Words = {
	title: "Too many wrong codes",
	text: "Nothing was approved.",
	tone: "warn",
};

/** A browser the popup showed, or was asked about, that has been answered somewhere else. */
export function closedWords(
	answer: Pick<BrowserAnswer, "browser" | "outcome" | "answeredBy">,
): Words {
	const { browser, outcome, answeredBy } = answer;
	const where = answeredBy?.device ?? "another device";
	if (outcome === "too-many") return TOO_MANY;
	if (outcome === "expired") return RAN_OUT;
	if (outcome === "refused")
		return {
			title: "Already refused",
			text: `You refused ${browser} on ${where}. Nothing was approved.`,
			tone: "bad",
		};
	return {
		title: "Already approved",
		text:
			answeredBy?.via === "button"
				? `${browser} was approved with the power button.`
				: answeredBy?.via === "cli"
					? `${browser} was approved with the command on the server.`
					: `You approved ${browser} on ${where}. Nothing to do here.`,
		tone: "ok",
	};
}

const TYPING = [
	"textarea",
	// every input that takes text: not the ones that are pressed
	'input:not([type="checkbox"]):not([type="radio"]):not([type="button"]):not([type="submit"]):not([type="range"])',
	"[contenteditable]:not([contenteditable='false'])",
	// a terminal or a machine console: keys go to it
	".xterm",
	".xterm *",
	"canvas",
	// an app in a frame: what is typed in it is not seen from here
	"iframe",
].join(", ");

/** The terminal app and a machine's console: what runs there is not to be covered. */
const CONSOLE_PATH = /^\/terminal(\/|$)|\/console(\/|$)/;

/** Whether the owner is in the middle of something on a phone. */
export function isBusy(
	doc: Document,
	{ path, sheetOpen }: { path: string; sheetOpen: boolean },
): boolean {
	if (sheetOpen || CONSOLE_PATH.test(path)) return true;
	const focused = doc.activeElement;
	return focused?.matches(TYPING) === true;
}

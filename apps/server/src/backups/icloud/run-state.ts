import {
	ICLOUD_ERROR_TEXT,
	type ICloudActive,
	type ICloudStep,
} from "@neo/shared";
import { zonedParts } from "../time.js";
import type { WorkerEvent } from "./events.js";

// What a running iCloud job shows about itself: named steps (the container, the sign-in, the code, then what is copied), the
// counts, and the last lines the worker said. All of it is built here from the worker's events, a small pure state machine that
// the job feeds and writes out (throttled) into its `state.json`.
//
// Whatever the container prints is data. Every text that comes from it passes `cleanLine`: no control characters, no secrets,
// no addresses, a short length. The page renders it as text, never as markup.

export type RunMode = "sync" | "test" | "immich" | "immich-test";

export type RunSnapshot = Pick<
	ICloudActive,
	"steps" | "phase" | "percent" | "lines" | "progress" | "code" | "retryAt"
>;

const MAX_LINES = 8;
const MAX_LINE = 200;
const MAX_WHERE = 100;
/** What `ICloudActive.steps` takes. */
const MAX_STEPS = 30;

const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu;
const URL = /https?:\/\/\S+/g;
const TOKEN = /[A-Za-z0-9+/=_-]{24,}/g;
// a verification code, or any number that could be one: six digits, or three and three (not the end of "1 234 567")
const CODE = /(?<![\d.,]|\d )(?:\d{6}|\d{3} \d{3})(?!\d|[ ,.]\d)/g;
// not `icon@2x.png`: a picture's scale with a file type as the whole "domain" stays readable; `bob@2x.io` is an address
const EMAIL =
	/[\w.+-]{1,64}@(?!\dx\.(?:png|jpe?g|gif|webp|svg|heic|heif|avif|tiff?|bmp|ico|pdf)(?![\w-]|\.[\w-]))[\w-]+(?:\.[\w-]+)+/gi;
const OCTET = "(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)";
// four valid octets that are not part of a longer dotted number and do not follow `v` or "version" (a version is not an address)
const IPV4 = new RegExp(
	`(?<![\\d.]|\\bv|\\bversion )${OCTET}(?:\\.${OCTET}){3}(?![\\d]|\\.\\d)`,
	"gi",
);
const H = "[0-9a-f]{1,4}";
const IPV6 = new RegExp(
	`(?<![\\w:])(?:(?:${H}:){7}${H}|(?:${H}:){1,6}(?::${H}){1,6}|(?:${H}:){1,7}:|::(?:${H}:){0,6}${H})(?![\\w:])`,
	"gi",
);
// Apple's session identifiers, whatever their length: `scnt=...`, `dsid=...`, `"dsid": "..."`, `X-APPLE-WEBAUTH-USER="..."`
const SESSION =
	/\b(x-apple-[\w-]+|scnt|dsid|sessionid|session_token|aasp|acn01)(["']?)\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi;
const DSID_SPACE = /\b(dsid)\s+\d{4,}/gi;
/** What the patterns look at: a line of megabytes is cut (after the secrets are replaced in all of it), so they stay cheap. */
const LOOKED_AT = 16_384;

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Every place a secret stands in `text`, in any case, replaced by one `<redacted>`; where secrets overlap or touch (a password
 * that holds the Apple ID, a secret repeated) the whole stretch is one.
 *
 * Each secret is a literal regex with `iu`: it compares by Unicode case folding, letter for letter and in place (`σ`, `ς` and
 * `Σ` are one letter, as are `ß` and `ẞ`; lowering the whole text would not do: `Σ` lowers by its neighbours and `İ` to two
 * characters). Repeats of a secret are one match, and a search goes on inside the last find (a secret that overlaps itself is
 * found whole too) but never so far back that it would find the same stretch again: linear for a line of megabytes.
 */
function hideSecrets(text: string, secrets: readonly string[]): string {
	let hidden: Uint8Array | null = null;
	for (const secret of secrets) {
		if (secret.length < 3) continue;
		const pattern = new RegExp(`(?:${escapeRegExp(secret)})+`, "giu");
		for (let m = pattern.exec(text); m; m = pattern.exec(text)) {
			const end = m.index + m[0].length;
			hidden ??= new Uint8Array(text.length);
			hidden.fill(1, m.index, end);
			// a find that overlaps this one ends after it, so it starts in its last `secret.length - 1` characters
			let next = Math.max(m.index + 1, end - secret.length + 1);
			const unit = text.charCodeAt(next);
			if (unit >= 0xdc00 && unit <= 0xdfff) next += 1;
			pattern.lastIndex = next;
		}
	}
	if (hidden === null) return text;
	let out = "";
	let from = 0;
	for (
		let start = hidden.indexOf(1);
		start !== -1;
		start = hidden.indexOf(1, from)
	) {
		const end = hidden.indexOf(0, start);
		out += `${text.slice(from, start)}<redacted>`;
		from = end === -1 ? text.length : end;
	}
	return out + text.slice(from);
}

/** What may be part of an address, a token or a session value: the cut drops a run of these at the end. */
const PART = /[\w.+\-@/=:%]/;
/** The longest part of an address or token the patterns can miss at a cut (an e-mail's 64 + `@` + a label under 24). */
const LONGEST_PART = 128;

/**
 * A line that was cut: what the cut left of an address, a token or a session value at its end is dropped (back to the last
 * character that cannot be part of one, at most 128 back), and `…` marks the cut. Linear: one step back per character.
 * The run's secrets were replaced in the whole line before the cut, so none of them can be half shown.
 */
function dropPartial(text: string): string {
	let end = text.length;
	const stop = Math.max(0, end - LONGEST_PART);
	while (end > stop && PART.test(text.charAt(end - 1))) end -= 1;
	// a high surrogate left without its pair
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	const head = text.slice(0, end).trimEnd();
	return head ? `${head}…` : "";
}

/** At most `max` UTF-16 units (what the page's schema counts), never half of a surrogate pair, `…` where it was cut. */
function cap(text: string, max: number): string {
	if (text.length <= max) return text;
	let end = max - 1;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end -= 1;
	return `${text.slice(0, end)}…`;
}

/**
 * One line of the worker's output made safe to keep and show: control and format characters are gone (a terminal escape, a
 * right-to-left override), the secrets of this run (the Apple ID, the password) and anything that looks like an address, a token
 * or a verification code are hidden, the length is capped. Empty when nothing is left.
 *
 * Order matters: the secrets are replaced in the whole text first (a literal, case-insensitive search: linear), so none of one
 * can sit at a cut; only then is a very long line cut, and what the cut left of an address or a token is dropped.
 */
export function cleanLine(
	raw: string,
	secrets: readonly string[],
	max = MAX_LINE,
): string {
	let text = hideSecrets(
		String(raw)
			.replace(/[\t\r\n]+/g, " ")
			.replace(CONTROL, ""),
		secrets,
	);
	text = text.replace(/[^\S ]+/g, " ").replace(/ {2,}/g, " ");
	const cut = text.length > LOOKED_AT;
	if (cut) text = text.slice(0, LOOKED_AT);
	text = text
		.replace(URL, "<url>")
		.replace(SESSION, "$1$2=<redacted>")
		.replace(DSID_SPACE, "$1 <redacted>")
		.replace(EMAIL, "<redacted>")
		.replace(IPV4, "<ip>")
		.replace(IPV6, "<ip>")
		.replace(TOKEN, "<redacted>")
		.replace(CODE, "<number>")
		.trim();
	if (cut) text = dropPartial(text);
	return cap(text, max);
}

const LABELS: Record<string, { run: string; test?: string }> = {
	signin: { run: "Signing in to Apple" },
	drive: { run: "Copying iCloud Drive", test: "Listing the Drive folders" },
	counting: { run: "Counting the photos" },
	library: { run: "Copying photos", test: "Checking the photo library" },
	"shared-library": { run: "Copying the Shared Photo Library" },
	hidden: { run: "Copying hidden photos" },
	"shared-albums": { run: "Copying shared albums" },
	albums: { run: "Saving the albums" },
	finish: { run: "Finishing" },
	immich: { run: "Updating Immich", test: "Checking Immich" },
};

/** The words for a stage the worker names; a test looks at things, a run copies them. */
export function stageLabel(
	name: string,
	mode: RunMode,
	secrets: readonly string[] = [],
): string {
	const label = LABELS[name];
	const looking = mode === "test" || mode === "immich-test";
	return (
		(looking ? label?.test : undefined) ??
		label?.run ??
		cleanLine(name, secrets, 40)
	);
}

/** `14:35`: the wall clock of `ms` in `zone`; empty for a zone that is not known. */
function clock(ms: number, zone: string): string {
	try {
		const { h, mi } = zonedParts(ms, zone);
		return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}`;
	} catch {
		return "";
	}
}

/**
 * What the container says goes to the job log: the first 250 lines at once, then the last 50 are kept. They are written before
 * the job's next own entry (a stage, the error) and when the container is over, so the log keeps its order and a closing
 * traceback is never lost; how many lines were left out is said where they would have been. Between entries at most 250 kept
 * lines more are written (a line and an entry taking turns for hours stay a log of bounded size); past that they are only
 * counted, until the last ones.
 */
export function containerLog(
	log: (line: string) => void,
	head = 250,
	tail = 50,
	between = 250,
) {
	let said = 0;
	let leftOut = 0;
	let written = 0;
	let kept: string[] = [];
	const flush = (last: boolean) => {
		if (!last) {
			const room = Math.max(0, between - written);
			if (kept.length > room) {
				leftOut += kept.length - room;
				kept = kept.slice(kept.length - room);
			}
			if (kept.length === 0) return;
			written += kept.length;
		}
		if (leftOut > 0)
			log(`(${leftOut} ${leftOut === 1 ? "line" : "lines"} left out)`);
		for (const line of kept) log(line);
		leftOut = 0;
		kept = [];
	};
	return {
		/** A line the container said, cleaned. */
		say(line: string): void {
			if (++said <= head) {
				log(line);
				return;
			}
			kept.push(line);
			if (kept.length > tail) {
				kept.shift();
				leftOut += 1;
			}
		},
		/** An entry of the job's own; `last` for the error, after which the kept lines are written whatever was written before. */
		entry(line: string, last = false): void {
			flush(last);
			log(line);
		},
		/** The container is over. */
		end(): void {
			flush(true);
		},
	};
}

const number = new Intl.NumberFormat("en-US");
const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

type Progress = NonNullable<RunSnapshot["progress"]>;
type Code = NonNullable<RunSnapshot["code"]>;

export class RunTracker {
	private steps: ICloudStep[] = [];
	private phase: string | null = null;
	private progress: Progress | null = null;
	private code: Code | null = null;
	private rejected: { resent: boolean } | null = null;
	/** When a scheduled run tries again (while it waits). */
	private retryAt: number | null = null;
	private lines: string[] = [];
	private mode: RunMode = "sync";
	private readonly secrets: string[];

	/** `secrets`: what must never reach a line (the Apple ID and its password). */
	constructor(opts: { secrets: readonly string[] }) {
		this.secrets = [...opts.secrets];
	}

	/** More values that must never reach a line (the Immich key, once it is known). */
	hide(...values: string[]): void {
		this.secrets.push(...values);
	}

	/** A worker container is about to start. A second one for Immich adds to the steps; any other starts them again. */
	begin(mode: RunMode): void {
		this.mode = mode;
		const immich = mode === "immich" || mode === "immich-test";
		// only the heads-up before the first try stays (a later try starts the steps over)
		if (
			!immich &&
			!(this.steps.length === 1 && this.steps[0]?.id === "announce")
		)
			this.steps = [];
		this.phase = null;
		this.progress = null;
		this.code = null;
		this.rejected = null;
		this.retryAt = null;
		this.add({
			id: immich ? "immich-container" : "container",
			label: immich
				? "Starting the Immich helper"
				: "Starting the iCloud container",
			state: "running",
		});
	}

	/** A text that is going to a log, the database or the page, cleaned with this run's secrets. */
	clean(text: string, max = MAX_LINE): string {
		return cleanLine(text, this.secrets, max);
	}

	/** The words for a stage, an unknown name cleaned like everything else the container says. */
	label(name: string): string {
		return stageLabel(name, this.mode, this.secrets);
	}

	/** A scheduled run tells the owner it starts in a minute, and waits. */
	announce(): void {
		// before a try again the failed try's steps and its wait are over: this starts the steps over, as `begin` does
		this.steps = [];
		this.retryAt = null;
		this.phase = null;
		this.progress = null;
		this.code = null;
		this.rejected = null;
		this.add({ id: "announce", label: "Starts in 1 minute", state: "running" });
	}

	/** The wait is over (`told`: the push message reached a device, `none`: nobody could be told). */
	announced(how: "told" | "none"): void {
		const step = this.find("announce");
		if (!step) return;
		if (step.state === "running") step.state = "done";
		step.label =
			how === "told"
				? "Told you one minute ahead"
				: "No notification could be sent";
	}

	/** The scheduled run waits to try again after Apple or the network failed. */
	waiting(until: number): void {
		this.retryAt = until;
		for (const step of this.steps)
			if (step.state === "running") step.state = "failed";
		this.phase = null;
		this.progress = null;
		this.code = null;
		this.add({
			id: "retry",
			label: "Waiting to try again",
			state: "running",
		});
	}

	/** At most the 30 steps the page accepts: past that the oldest finished one makes room. */
	private add(step: ICloudStep): void {
		this.steps.push(step);
		while (this.steps.length > MAX_STEPS) {
			const i = this.steps.findIndex((s) => s.state === "done");
			this.steps.splice(Math.max(i, 0), 1);
		}
	}

	/** A line of text for the last lines. Cleaned here. */
	line(text: string): void {
		const clean = cleanLine(text, this.secrets);
		if (!clean) return;
		this.lines.push(clean);
		if (this.lines.length > MAX_LINES)
			this.lines.splice(0, this.lines.length - MAX_LINES);
	}

	event(event: WorkerEvent): void {
		this.settle("container");
		this.settle("immich-container");
		switch (event.event) {
			case "stage":
				this.stage(event.name);
				break;
			case "code": {
				const step = this.find("code");
				if (!step)
					this.add({
						id: "code",
						label: "Waiting for your verification code",
						state: "running",
					});
				else step.state = "running";
				this.code = {
					method: cleanLine(event.method, this.secrets, 40),
					left: event.left,
					rejected: this.rejected !== null,
					resent: this.rejected?.resent ?? false,
				};
				break;
			}
			case "code-rejected":
				this.rejected = { resent: event.resent };
				break;
			case "signed-in": {
				this.settle("signin");
				const code = this.find("code");
				if (code) {
					code.state = "done";
					code.label = "Verification code accepted";
				}
				this.code = null;
				break;
			}
			case "progress":
				this.progress = {
					checked: event.checked,
					downloaded: event.downloaded,
					bytes: event.bytes,
					skipped: event.skipped,
					items: event.items,
					total: event.total,
					where: event.where
						? cleanLine(event.where, this.secrets, MAX_WHERE) || null
						: null,
				};
				break;
			case "log":
				this.line(event.message);
				break;
			case "done":
				this.finish("done");
				break;
			case "error":
				this.line(`${ICLOUD_ERROR_TEXT[event.code]} ${event.detail}`);
				this.finish("failed");
				break;
			default:
				// archive, skipped, drive-folders, probe, immich-done: counted or kept elsewhere, nothing to show
				break;
		}
	}

	/** The container is over. What still runs ends as done (a good run) or failed (an error, a stop, a crash). */
	end(outcome: "ok" | "failed"): void {
		this.finish(outcome === "ok" ? "done" : "failed");
	}

	snapshot(): RunSnapshot {
		return {
			steps: this.steps.map((s) => ({ ...s })),
			phase: this.phase,
			percent: this.percent(),
			lines: [...this.lines],
			progress: this.progress ? { ...this.progress } : null,
			code: this.code ? { ...this.code } : null,
			retryAt: this.retryAt,
		};
	}

	/** Only the photo library has a total (Apple says how many pictures there are); every other part has a count and no end. */
	private percent(): number | null {
		const p = this.progress;
		if (this.phase !== "library" || !p?.total) return null;
		return Math.min(99, (p.items / p.total) * 100);
	}

	/**
	 * The one line the job's progress shows: the step and the count, in words. While a scheduled run waits, the time of the next
	 * try in `zone` (the host's, like every time in Backups); no time without a zone or for one that is not known.
	 */
	words(zone?: string): string {
		const running = this.steps.filter((s) => s.state === "running").at(-1);
		if (running?.id === "retry" && this.retryAt !== null && zone) {
			const at = clock(this.retryAt, zone);
			return at ? `${running.label} at ${at}` : running.label;
		}
		const head = running?.label ?? "Working";
		const p = this.progress;
		if (!p) return head;
		const parts =
			this.phase === "library" && p.total
				? [`${number.format(p.items)} of ${number.format(p.total)} photos`]
				: [`${number.format(p.checked)} files checked`];
		if (p.downloaded > 0)
			parts.push(`${number.format(p.downloaded)} new (${gigabytes(p.bytes)})`);
		if (p.skipped > 0)
			parts.push(`${number.format(p.skipped)} could not be saved`);
		return `${head}: ${parts.join(", ")}`;
	}

	private find(id: string): ICloudStep | undefined {
		return this.steps.find((s) => s.id === id);
	}

	private settle(id: string): void {
		const step = this.find(id);
		if (step?.state === "running") step.state = "done";
	}

	private stage(raw: string): void {
		const text = this.label(raw);
		// the name is the step's id and the phase: cleaned, as it is also what the page is told
		const name = this.clean(raw, 40) || "other";
		// the worker names a stage again for every shared album: one step, one line
		const again = this.find(name);
		if (name !== "signin")
			for (const step of this.steps)
				if (step.state === "running" && step !== again) step.state = "done";
		this.phase = name;
		if (again) {
			again.state = "running";
			return;
		}
		this.add({ id: name, label: text, state: "running" });
	}

	private finish(state: "done" | "failed"): void {
		for (const step of this.steps)
			if (step.state === "running") step.state = state;
		this.code = null;
	}
}

/**
 * The steps of the job itself (the list in Activity and the run list). It remembers which one runs, so that a failure or a Stop
 * marks that one and not just the job: no step stays "running" after the job ended.
 */
export function stepCursor(
	set: (
		index: number,
		state: "pending" | "running" | "done" | "failed",
	) => void,
) {
	let current: number | null = null;
	return {
		run(index: number) {
			current = index;
			set(index, "running");
		},
		done(index: number) {
			if (current === index) current = null;
			set(index, "done");
		},
		/** The running step is done, the next one runs. */
		next(index: number) {
			if (current !== null) this.done(current);
			this.run(index);
		},
		/** Back to waiting, for another try. */
		reset(index: number) {
			if (current === index) current = null;
			set(index, "pending");
		},
		/** The step that runs failed (an error, a Stop). */
		fail() {
			if (current === null) return;
			const index = current;
			current = null;
			set(index, "failed");
		},
	};
}

/**
 * Runs `publish` at once for a first or an urgent change and at most once per `every` ms for the rest, with a last write for
 * what came in between: a worker that reports every file does not become a write for every file.
 */
export class Throttled {
	private last = Number.NEGATIVE_INFINITY;
	private dirty = false;
	private timer: NodeJS.Timeout | null = null;

	constructor(
		private readonly publish: () => void,
		private readonly clock: () => number,
		private readonly every = 1000,
	) {}

	touch(urgent = false): void {
		this.dirty = true;
		const wait = this.last + this.every - this.clock();
		if (urgent || wait <= 0) {
			this.flush();
			return;
		}
		if (this.timer) return;
		this.timer = setTimeout(() => this.flush(), wait);
		this.timer.unref();
	}

	/** Writes what is waiting, now. */
	flush(): void {
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
		if (!this.dirty) return;
		this.dirty = false;
		this.last = this.clock();
		this.publish();
	}
}

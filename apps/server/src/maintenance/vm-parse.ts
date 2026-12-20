import type { AptPackage } from "@neo/shared";
import { parseSimulate } from "../updates/apt/parse.js";

// The answer of the fixed collection script (`VM_COLLECT_SCRIPT`). Everything in it comes from a machine neo does not
// control: each section has a size cap, every line that is kept is matched against a strict pattern, and an answer without
// the end marker is a failed collection, never "up to date".

/** The sections, in the order the script prints them. */
export const VM_SECTIONS = [
	"os-release",
	"lists",
	"dpkg",
	"simulate",
	"reboot",
	"end",
] as const;
type Section = (typeof VM_SECTIONS)[number];

/** Bytes per section (text plus its newlines); the spec's caps (section 5.1). */
export const VM_SECTION_CAPS: Record<Exclude<Section, "end">, number> = {
	"os-release": 16 * 1024,
	lists: 256,
	dpkg: 8 * 1024 * 1024,
	simulate: 1024 * 1024,
	reboot: 64,
};
/** Past this many bytes in all, the collector stops listening. */
export const VM_ANSWER_HARD_CAP =
	Object.values(VM_SECTION_CAPS).reduce((a, b) => a + b, 0) + 64 * 1024;

const MAX_OS_KEYS = 40;
const OS_LINE = /^([A-Z][A-Z0-9_]{0,39})=(.*)$/;
const MAX_VALUE = 200;

/** A reason that can be shown to the owner. */
export class VmAnswerError extends Error {}

export interface VmAnswer {
	osRelease: Record<string, string>;
	/** Seconds since the epoch on the VM: the newest file of its package lists, and its clock now; null without lists. */
	listsAgeMs: number | null;
	/** The VM's dpkg status file, verbatim (it goes to the vulnerability scan). */
	dpkgStatus: Buffer;
	updates: AptPackage[];
	keptBack: string[];
	rebootRequired: boolean;
}

/** Whether a guest is dpkg-based: `ID` is debian or ubuntu, or `ID_LIKE` names debian. */
export function isDebianLike(osRelease: Record<string, string>): boolean {
	const id = osRelease.ID?.toLowerCase();
	if (id === "debian" || id === "ubuntu") return true;
	return (osRelease.ID_LIKE ?? "")
		.toLowerCase()
		.split(/\s+/)
		.includes("debian");
}

function cleanValue(raw: string): string {
	let value = raw.trim();
	const quote = value[0];
	if ((quote === '"' || quote === "'") && value.endsWith(quote))
		value = value.slice(1, -1);
	// Control characters never reach the page.
	return [...value]
		.filter((ch) => {
			const code = ch.codePointAt(0) ?? 0;
			return !(
				code < 0x20 ||
				(code >= 0x7f && code <= 0x9f) ||
				code === 0x2028 ||
				code === 0x2029
			);
		})
		.join("")
		.slice(0, MAX_VALUE);
}

/** Reads the answer line by line, so a runaway answer can be stopped while it arrives. */
export class VmAnswerReader {
	#at = 0;
	#bytes = new Map<Section, number>();
	#lines = new Map<Section, string[]>();
	#total = 0;
	#over: string | null = null;

	/** Set once a cap is passed: the caller stops the script. */
	get overflow(): string | null {
		return this.#over;
	}

	/** One line of the script's standard output (without its newline). */
	push(line: string): void {
		if (this.#over || this.#at >= VM_SECTIONS.length) return;
		const next = VM_SECTIONS[this.#at];
		const current = this.#at === 0 ? null : VM_SECTIONS[this.#at - 1];
		if (next && line === `== ${next} ==`) {
			this.#at += 1;
			return;
		}
		if (!current || current === "end") return; // before the first marker: ignored
		const size = Buffer.byteLength(line, "utf8") + 1;
		this.#total += size;
		const used = (this.#bytes.get(current) ?? 0) + size;
		this.#bytes.set(current, used);
		if (used > VM_SECTION_CAPS[current]) {
			this.#over = `the ${current} section is larger than ${VM_SECTION_CAPS[current]} bytes`;
			return;
		}
		if (this.#total > VM_ANSWER_HARD_CAP) {
			this.#over = "the answer is too large";
			return;
		}
		const lines = this.#lines.get(current);
		if (lines) lines.push(line);
		else this.#lines.set(current, [line]);
	}

	/** The parsed answer, or a `VmAnswerError` saying why it is not one. */
	finish(): VmAnswer {
		if (this.#over) throw new VmAnswerError(this.#over);
		if (this.#at < VM_SECTIONS.length)
			throw new VmAnswerError("the answer is incomplete");
		const section = (name: Section) => this.#lines.get(name) ?? [];

		const osRelease: Record<string, string> = {};
		for (const line of section("os-release")) {
			const m = OS_LINE.exec(line);
			if (!m?.[1] || m[2] === undefined) continue;
			if (Object.keys(osRelease).length >= MAX_OS_KEYS) break;
			osRelease[m[1]] = cleanValue(m[2]);
		}

		// The newest mtime of the package lists and the VM's own clock, both in seconds.
		const seconds = (key: string): number | null => {
			for (const line of section("lists")) {
				const m = new RegExp(`^${key}=(\\d{1,12})$`).exec(line.trim());
				if (m?.[1]) return Number(m[1]);
			}
			return null;
		};
		const newest = seconds("newest");
		const now = seconds("now");
		const listsAgeMs =
			newest !== null && now !== null && now >= newest
				? (now - newest) * 1000
				: null;

		const { packages, keptBack } = parseSimulate(
			section("simulate").join("\n"),
		);
		return {
			osRelease,
			listsAgeMs,
			dpkgStatus: Buffer.from(`${section("dpkg").join("\n")}\n`, "utf8"),
			updates: packages,
			keptBack,
			rebootRequired: section("reboot").some((l) => l.trim() === "yes"),
		};
	}
}

/** Convenience for tests and callers that have the whole text. */
export function parseVmAnswer(text: string): VmAnswer {
	const reader = new VmAnswerReader();
	for (const line of text.split("\n")) reader.push(line.replace(/\r$/, ""));
	return reader.finish();
}

/**
 * The script the collection runs as the enrolled user: no root, no input from the owner, no argument. It prints marker
 * lines between the sections the parser above reads. `LC_ALL=C` keeps apt's words the ones the parser knows.
 */
export const VM_COLLECT_SCRIPT = [
	"export LC_ALL=C",
	"echo '== os-release =='",
	"cat /etc/os-release 2>/dev/null",
	"echo",
	"echo '== lists =='",
	"newest=$(find /var/lib/apt/lists -maxdepth 1 -type f ! -name lock -exec stat -c %Y {} + 2>/dev/null | sort -n | tail -n 1)",
	'echo "newest=$newest"',
	'echo "now=$(date +%s)"',
	"echo '== dpkg =='",
	"cat /var/lib/dpkg/status 2>/dev/null",
	"echo",
	"echo '== simulate =='",
	"apt-get -s -o Debug::NoLocking=1 upgrade 2>&1",
	"echo '== reboot =='",
	"test -e /run/reboot-required && echo yes",
	"echo '== end =='",
	"exit 0",
].join("\n");

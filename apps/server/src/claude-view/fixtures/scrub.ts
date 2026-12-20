// Turns a real Claude Code transcript into a fixture that is safe to commit: the record types the view reads stay whole, every
// other type shrinks to its envelope, the owner's home and working folder are replaced, and nothing is written when one of the
// given secrets is still in the result. The recorder in `tests/integration-real/claude-push.real-claude.test.ts` uses it.

/** The record types the view reads. */
export const KEEP_TYPES = [
	"user",
	"assistant",
	"system",
	"queue-operation",
	"custom-title",
	"ai-title",
	"permission-mode",
	"cost-state",
	"summary",
] as const;

export interface ScrubContext {
	/** The home folder of the machine the session ran on: becomes `/home/user`. */
	home: string;
	/** The working folder of the session: becomes `/work/demo`. */
	cwd: string;
	/** Values that must not be in the output (a token, a key): the scrub throws when one is. */
	secrets: readonly string[];
}

export const SCRUBBED_HOME = "/home/user";
export const SCRUBBED_CWD = "/work/demo";

const ENVELOPE = ["uuid", "timestamp", "sessionId", "version"] as const;

const isRec = (v: unknown): v is Record<string, unknown> =>
	typeof v === "object" && v !== null && !Array.isArray(v);

function replaceIn(value: unknown, pairs: [string, string][]): unknown {
	if (typeof value === "string") {
		let out = value;
		for (const [from, to] of pairs) out = out.split(from).join(to);
		return out;
	}
	if (Array.isArray(value)) return value.map((v) => replaceIn(v, pairs));
	if (isRec(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, v] of Object.entries(value))
			out[key] = replaceIn(v, pairs);
		return out;
	}
	return value;
}

export function scrubTranscript(
	jsonl: string,
	ctx: ScrubContext,
): { jsonl: string; otherTypes: Record<string, number> } {
	// the longer path first: the working folder usually sits inside the home
	const pairs: [string, string][] = [
		[ctx.cwd, SCRUBBED_CWD],
		[ctx.home, SCRUBBED_HOME],
	];
	const otherTypes: Record<string, number> = {};
	const lines: string[] = [];
	for (const line of jsonl.split("\n")) {
		if (line.trim() === "") continue;
		let record: unknown;
		try {
			record = JSON.parse(line);
		} catch {
			otherTypes["(unreadable)"] = (otherTypes["(unreadable)"] ?? 0) + 1;
			continue;
		}
		if (!isRec(record) || typeof record.type !== "string") {
			otherTypes["(no type)"] = (otherTypes["(no type)"] ?? 0) + 1;
			continue;
		}
		const type = record.type;
		let kept: Record<string, unknown> = record;
		if (!(KEEP_TYPES as readonly string[]).includes(type)) {
			otherTypes[type] = (otherTypes[type] ?? 0) + 1;
			kept = { type };
			for (const key of ENVELOPE)
				if (typeof record[key] === "string") kept[key] = record[key];
		}
		lines.push(JSON.stringify(replaceIn(kept, pairs)));
	}
	const out = lines.length > 0 ? `${lines.join("\n")}\n` : "";
	for (const secret of ctx.secrets)
		if (secret !== "" && out.includes(secret))
			throw new Error("A secret is still in the scrubbed transcript");
	return { jsonl: out, otherTypes };
}

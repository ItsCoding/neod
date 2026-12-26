// What the tests of the running notes share: the rows of a made-up conversation, a session in a project that was answered, and
// what reached neod and the model. Made-up projects, files and conversations only.

import {
	append,
	type Computer,
	claudeCode,
	computer,
	DIR,
	type ModelCall,
	Neod,
	pass,
	ROOT,
	SESSION,
} from "./mod-memory-harness.js";

export const CURRENT = `${DIR}/${SESSION}.jsonl`;
export const OTHER = "44444444-4444-4444-8444-444444444444";
export const MINUTE = 60_000;
/** The pause after which what waits is looked at again. */
export const PAUSE = 5 * MINUTE;
export const LONG =
	"Page the list of plants, twenty at a time, newest first. ".repeat(8);

let serial = 0;
const uuid = () =>
	`bbbbbbbb-0000-4000-8000-${String(++serial).padStart(12, "0")}`;
export const row = (pc: Computer, type: string, extra: object = {}) => ({
	type,
	uuid: uuid(),
	timestamp: new Date(pc.now).toISOString(),
	cwd: ROOT,
	sessionId: SESSION,
	isSidechain: false,
	...extra,
});
export const typed = (pc: Computer, text: string, extra: object = {}) =>
	row(pc, "user", {
		origin: { kind: "human" },
		promptSource: "typed",
		message: { role: "user", content: text },
		...extra,
	});
export const say = (pc: Computer, text: string, extra: object = {}) =>
	row(pc, "assistant", {
		message: {
			id: `msg_${uuid()}`,
			role: "assistant",
			content: [{ type: "text", text }],
		},
		...extra,
	});
export function ran(
	pc: Computer,
	command: string,
	printed: string,
	extra = {},
) {
	const id = `toolu_${uuid()}`;
	return [
		row(pc, "assistant", {
			message: {
				id: `msg_${uuid()}`,
				role: "assistant",
				content: [{ type: "tool_use", id, name: "Bash", input: { command } }],
			},
			...extra,
		}),
		row(pc, "user", {
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: id, content: printed }],
			},
			toolUseResult: { stdout: printed, stderr: "" },
			...extra,
		}),
	];
}
export function edited(pc: Computer, file: string, after: string) {
	const id = `toolu_${uuid()}`;
	return [
		row(pc, "assistant", {
			message: {
				id: `msg_${uuid()}`,
				role: "assistant",
				content: [
					{
						type: "tool_use",
						id,
						name: "Edit",
						input: {
							file_path: `${ROOT}/${file}`,
							old_string: "const a = 1",
							new_string: after,
						},
					},
				],
			},
		}),
		row(pc, "user", {
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: id, content: "ok" }],
			},
		}),
	];
}
export const write = (pc: Computer, rows: object[], path = CURRENT) =>
	append(pc, path, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));

/** A turn that did something: a message, a command and an answer. */
export const work = (pc: Computer, said = LONG) => [
	typed(pc, said),
	...ran(pc, "pnpm test", "12 passed"),
	say(pc, "Done, the list is paged."),
];

export interface Setup {
	notes?: boolean;
	answer?: "Yes" | "Only facts, no full conversation" | "No" | "Ask later";
	interactive?: boolean;
	/** Sets neod up before the computer says hello to it. */
	neod?: (neod: Neod) => void;
}

/** A session in a project answered `answer`, on a computer that writes notes unless `notes` is false. */
export async function session({
	notes = true,
	answer = "Yes",
	interactive = true,
	neod: setUp,
}: Setup = {}) {
	const pc = computer();
	pc.interactive = interactive;
	pc.replies = [answer, "No, only from now on"];
	const neod = new Neod();
	neod.notes = notes;
	neod.drawing = true;
	setUp?.(neod);
	// without anybody to ask, the project was answered before
	if (!interactive) {
		const before = computer();
		before.replies = [answer, "No, only from now on"];
		const first = claudeCode(before, neod);
		await first.start();
		await pass(before, 2 * MINUTE);
		pc.store = before.store;
		pc.now = before.now + MINUTE;
	}
	const claude = claudeCode(pc, neod);
	await claude.start();
	await claude.turn();
	await pass(pc, 2 * MINUTE);
	/** One turn: what is written into the conversation, and its end. */
	const turn = async (rows: object[] = work(pc), reason = "answer") => {
		await claude.turnStart();
		write(pc, rows);
		await claude.turn(reason);
	};
	return { pc, neod, claude, turn };
}

/** The notes that arrived at neod, in order. */
export const notes = (neod: Neod) => neod.noted.flatMap((r) => r.notes ?? []);
export const summaries = (neod: Neod) =>
	neod.noted.flatMap((r) => (r.summary ? [r.summary] : []));
export const noteCalls = (pc: Computer) =>
	pc.modelCalls.filter((c: ModelCall) => "notes" in c.schema.properties);
export const summaryCalls = (pc: Computer) =>
	pc.modelCalls.filter((c: ModelCall) => "asked" in c.schema.properties);
/** What the computer keeps for itself of the running notes. */
export const kept = (pc: Computer) =>
	JSON.parse(pc.store.get("note-status")?.value ?? "{}") as {
		left?: Record<string, unknown>[];
	};

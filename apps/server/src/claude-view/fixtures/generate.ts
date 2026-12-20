import { open } from "node:fs/promises";

// A big, 2.1.349-shaped transcript for the exit test, written in turns: a typed prompt "p<n>", an assistant message of three
// records (thinking, text, a Bash call) that share one usage, the call's result with its `toolUseResult`, a closing answer and
// a turn_duration record. Every `imageEvery` lines a turn also reads an image: the record carries its base64 twice (the content
// and `toolUseResult.file.base64`), like Claude Code writes it, so most of the bytes are in a few lines far over the others.

export interface Generated {
	bytes: number;
	lines: number;
	/** The text of the typed prompts, in order. */
	userMessages: string[];
}

export interface GenerateOptions {
	sessionId?: string;
	/** A turn reads an image each time this many lines were written (default 400). */
	imageEvery?: number;
}

export const GENERATED_SESSION = "11111111-1111-4111-8111-111111111111";
const IMAGE_BASE64_BYTES = 700 * 1024;
const STDOUT = Array.from(
	{ length: 8 },
	(_, i) => `file-${i}.ts  1204  src`,
).join("\n");

const stamp = (turn: number, step: number) =>
	new Date(Date.UTC(2026, 0, 1) + turn * 60_000 + step * 1000).toISOString();

/** One turn as JSON lines. `withImage` adds a Read of an image before the closing answer. */
export function turnLines(
	turn: number,
	sessionId = GENERATED_SESSION,
	withImage = false,
): string[] {
	const common = { isSidechain: false, sessionId, version: "2.1.349" };
	const usage = {
		input_tokens: 100 + turn,
		cache_creation_input_tokens: 0,
		cache_read_input_tokens: 1000,
		output_tokens: 50,
	};
	const assistant = (
		n: number,
		message: string,
		content: unknown,
		stop = "tool_use",
		parent = `a${turn}-${n - 1}`,
	) => ({
		...common,
		parentUuid: parent,
		type: "assistant",
		requestId: `req-${turn}-${message}`,
		message: {
			model: "claude-sonnet-5-5",
			id: `msg-${turn}-${message}`,
			type: "message",
			role: "assistant",
			content: [content],
			stop_reason: stop,
			usage,
		},
		uuid: `a${turn}-${n}`,
		timestamp: stamp(turn, n),
	});
	const result = (
		n: number,
		callId: string,
		content: unknown,
		view: unknown,
	) => ({
		...common,
		parentUuid: `a${turn}-${n - 1}`,
		type: "user",
		message: {
			role: "user",
			content: [{ type: "tool_result", tool_use_id: callId, content }],
		},
		uuid: `u${turn}-${n}`,
		timestamp: stamp(turn, n),
		toolUseResult: view,
		permissionDecision: {
			decision: "accept",
			source: "config",
			reasonType: "mode",
		},
	});
	const records: unknown[] = [
		{
			...common,
			parentUuid: null,
			promptId: `p-${turn}`,
			type: "user",
			message: { role: "user", content: `p${turn}` },
			uuid: `u${turn}-0`,
			timestamp: stamp(turn, 0),
			cwd: "/work/demo",
			promptSource: "typed",
			origin: { kind: "human" },
		},
		assistant(1, "a", {
			type: "thinking",
			thinking: `Plan for p${turn}: list the files first.`,
		}),
		assistant(2, "a", { type: "text", text: `Looking at **turn ${turn}**.` }),
		assistant(3, "a", {
			type: "tool_use",
			id: `toolu_b${turn}`,
			name: "Bash",
			input: { command: `ls -la turn-${turn}`, description: "List files" },
		}),
		result(4, `toolu_b${turn}`, STDOUT, {
			stdout: STDOUT,
			stderr: "",
			interrupted: false,
			isImage: false,
		}),
	];
	let n = 5;
	if (withImage) {
		const data = "QUJD".repeat(IMAGE_BASE64_BYTES / 4);
		records.push(
			assistant(n, "i", {
				type: "tool_use",
				id: `toolu_i${turn}`,
				name: "Read",
				input: { file_path: `/work/demo/shot-${turn}.png` },
			}),
		);
		n += 1;
		records.push(
			result(
				n,
				`toolu_i${turn}`,
				[
					{
						type: "image",
						source: { type: "base64", media_type: "image/png", data },
					},
				],
				{
					type: "image",
					file: {
						base64: data,
						type: "image/png",
						originalSize: IMAGE_BASE64_BYTES,
						dimensions: {
							originalWidth: 1600,
							originalHeight: 900,
							displayWidth: 800,
							displayHeight: 450,
						},
					},
				},
			),
		);
		n += 1;
	}
	records.push(
		assistant(
			n,
			"z",
			{ type: "text", text: `Done with turn ${turn}.` },
			"end_turn",
		),
		{
			...common,
			parentUuid: `a${turn}-${n}`,
			type: "system",
			subtype: "turn_duration",
			durationMs: 2000,
			messageCount: 6,
			uuid: `s${turn}-${n + 1}`,
			timestamp: stamp(turn, n + 1),
			isMeta: false,
		},
	);
	return records.map((record) => JSON.stringify(record));
}

const CHUNK_BYTES = 1024 * 1024;

/** Writes whole turns until the file is at least `targetBytes` long. */
export async function writeBigTranscript(
	path: string,
	targetBytes: number,
	options: GenerateOptions = {},
): Promise<Generated> {
	const sessionId = options.sessionId ?? GENERATED_SESSION;
	const imageEvery = options.imageEvery ?? 400;
	const file = await open(path, "w");
	const generated: Generated = { bytes: 0, lines: 0, userMessages: [] };
	let pending: string[] = [];
	let pendingBytes = 0;
	let nextImageAt = imageEvery;
	const flush = async () => {
		if (pending.length === 0) return;
		await file.write(`${pending.join("\n")}\n`);
		pending = [];
		pendingBytes = 0;
	};
	try {
		for (let turn = 1; generated.bytes < targetBytes; turn++) {
			const withImage = generated.lines >= nextImageAt;
			if (withImage) nextImageAt = generated.lines + imageEvery;
			for (const line of turnLines(turn, sessionId, withImage)) {
				pending.push(line);
				pendingBytes += Buffer.byteLength(line) + 1;
				generated.bytes += Buffer.byteLength(line) + 1;
				generated.lines += 1;
			}
			generated.userMessages.push(`p${turn}`);
			if (pendingBytes >= CHUNK_BYTES) await flush();
		}
		await flush();
	} finally {
		await file.close();
	}
	return generated;
}

/** Appends `count` more turns after the `generated` ones, like a live session going on; returns the new prompts. */
export async function appendTurns(
	path: string,
	generated: Generated,
	count: number,
	sessionId = GENERATED_SESSION,
): Promise<string[]> {
	const file = await open(path, "a");
	const added: string[] = [];
	try {
		for (let i = 0; i < count; i++) {
			const turn = generated.userMessages.length + added.length + 1;
			await file.write(`${turnLines(turn, sessionId).join("\n")}\n`);
			added.push(`p${turn}`);
		}
	} finally {
		await file.close();
	}
	return added;
}

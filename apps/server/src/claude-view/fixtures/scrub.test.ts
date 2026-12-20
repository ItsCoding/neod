import { describe, expect, it } from "vitest";
import { KEEP_TYPES, scrubTranscript } from "./scrub.js";

const ctx = {
	home: "/home/user",
	cwd: "/home/user/cv-scratch/record",
	secrets: [] as string[],
};
const lines = (...records: object[]) =>
	`${records.map((r) => JSON.stringify(r)).join("\n")}\n`;

describe("scrubTranscript", () => {
	it("reduces unknown record types to their envelope and replaces home and cwd", () => {
		const { jsonl, otherTypes } = scrubTranscript(
			lines(
				{
					type: "attachment",
					uuid: "x1",
					timestamp: "t",
					sessionId: "s",
					version: "2.1.353",
					attachment: { text: "private note", path: "/home/user/.ssh/id" },
				},
				{
					type: "user",
					uuid: "u1",
					message: {
						role: "user",
						content:
							"edit /home/user/cv-scratch/record/a.ts and read /home/user/notes.md",
					},
				},
			),
			ctx,
		);
		const [first, second] = jsonl
			.trim()
			.split("\n")
			.map((l) => JSON.parse(l));
		expect(first).toEqual({
			type: "attachment",
			uuid: "x1",
			timestamp: "t",
			sessionId: "s",
			version: "2.1.353",
		});
		expect(second.message.content).toBe(
			"edit /work/demo/a.ts and read /home/user/notes.md",
		);
		expect(otherTypes).toEqual({ attachment: 1 });
		expect(jsonl).not.toContain("private note");
	});

	it("keeps the types the view reads whole", () => {
		const records = KEEP_TYPES.map((type) => ({ type, extra: `kept ${type}` }));
		const { jsonl, otherTypes } = scrubTranscript(lines(...records), ctx);
		expect(
			jsonl
				.trim()
				.split("\n")
				.map((l) => JSON.parse(l)),
		).toEqual(records);
		expect(otherTypes).toEqual({});
	});

	it("refuses to write a fixture that still holds a secret", () => {
		expect(() =>
			scrubTranscript(
				lines({ type: "user", message: { content: "token sk-test-123 here" } }),
				{ ...ctx, secrets: ["sk-test-123"] },
			),
		).toThrow(/secret/);
		// the message never prints the secret
		try {
			scrubTranscript(
				lines({ type: "user", message: { content: "sk-test-123" } }),
				{
					...ctx,
					secrets: ["sk-test-123"],
				},
			);
		} catch (e) {
			expect(String(e)).not.toContain("sk-test-123");
		}
	});

	it("counts lines it cannot read and ignores an empty secret", () => {
		const { jsonl, otherTypes } = scrubTranscript(
			`not json\n${JSON.stringify({ type: "user", message: { content: "ok" } })}\n\n`,
			{ ...ctx, secrets: [""] },
		);
		expect(otherTypes).toEqual({ "(unreadable)": 1 });
		expect(jsonl.trim().split("\n")).toHaveLength(1);
	});
});

// What the computer keeps of a long session: the newest notes whole, of the older ones only what it needs to know them by;
// a summary deleted in neod is heard of however many notes there are. Made-up projects only.

import { describe, expect, it } from "vitest";
import { answered, pass, SESSION } from "./mod-memory-harness.js";
import {
	LONG,
	MINUTE,
	noteCalls,
	notes,
	session,
	summaries,
	work,
} from "./mod-memory-session.js";

interface Kept {
	id: string;
	kind: string;
	title?: string;
	text?: string;
}

describe("a session with more than six hundred notes", () => {
	it("keeps the older ones short, and hears that its summary was deleted", async () => {
		const s = await session();
		let done = "OLDSTATE the list is paged.";
		let next = 0;
		s.pc.model = () =>
			answered({
				notes: Array.from({ length: 5 }, () => ({
					kind: "change",
					title: `Change number ${++next}`,
					text: "Something was changed.",
				})),
				session: { asked: "Page the list", done, learned: "", next: "" },
			});
		for (let i = 0; i < 121; i++) {
			await s.turn(work(s.pc, `TURN${i} ${LONG}`));
			await pass(s.pc, MINUTE);
		}
		expect(notes(s.neod)).toHaveLength(605);

		const stored = [...s.pc.store.entries()].find(
			([key]) => key.startsWith("n:") && key.endsWith(`:${SESSION}`),
		);
		const entry = JSON.parse(stored?.[1].value ?? "{}") as { notes: Kept[] };
		expect(entry.notes).toHaveLength(605);
		expect(entry.notes.filter((note) => note.title !== undefined)).toHaveLength(
			100,
		);
		expect(entry.notes[0]).toMatchObject({ kind: "change" });
		expect(entry.notes[0]?.text).toBeUndefined();

		await s.claude.compact({ trigger: "manual" });
		const told = s.pc.appended
			.map((a) => a.message.content.map((c) => c.text).join(""))
			.join("\n");
		expect(told).toContain("Change number 605");
		expect(told).not.toContain("undefined");

		s.neod.deleted.add(summaries(s.neod).at(-1)?.id as string);
		done = "";
		await pass(s.pc, MINUTE);
		await s.turn(work(s.pc, `TURN999 ${LONG}`));
		expect(noteCalls(s.pc).at(-1)?.prompt).not.toContain("OLDSTATE");
	}, 120_000);
});

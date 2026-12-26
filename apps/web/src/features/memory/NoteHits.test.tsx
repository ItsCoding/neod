import type { MemoryNote } from "@neo/shared";
import { cleanup, render } from "@testing-library/react";
import { afterEach, expect, test } from "vitest";
import { NoteHits } from "./NoteHits";

afterEach(cleanup);

const note: MemoryNote = {
	id: "n-1",
	project: "p-1",
	session: "s-1",
	device: "d-1",
	by: "computer",
	kind: "decision",
	title: "Where the beds are kept",
	text: "They are stored in one file.",
	quote: "Beds live in one file, never in a database.",
	files: [],
	first: 1,
	last: 2,
	at: 0,
};

test("a decision that matches a search shows the developer's own words", () => {
	const { container } = render(
		<NoteHits
			notes={[note]}
			summaries={[]}
			projects={[]}
			words={["database"]}
		/>,
	);
	expect(container.textContent).toContain(
		"Your words: “Beds live in one file, never in a database.”",
	);
});

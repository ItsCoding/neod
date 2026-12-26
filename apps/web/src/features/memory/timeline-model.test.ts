import { describe, expect, test } from "vitest";
import { type Entry, totals } from "./timeline-model";

const session = (at: number, key = "claude-1"): Entry => ({
	kind: "session",
	at,
	lastAt: at,
	project: "p1",
	device: "d1",
	session: "s1",
	key,
	title: "Raise the garden beds",
	tokens: 10,
	model: null,
	late: null,
});

describe("totals", () => {
	test("a session that stands on several days is one session, with all its tokens", () => {
		expect(
			totals([session(1), session(2), session(3, "claude-2")]),
		).toMatchObject({ sessions: 2, tokens: 30 });
	});
});

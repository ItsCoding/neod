import type {
	MemoryFact,
	MemoryPageChange,
	MemoryPageSummary,
	MemoryPageView,
	MemoryParagraph,
} from "@neo/shared";

// Made-up, neutral pages and facts for the tests of the page screens.

export const paragraph = (
	over: Partial<MemoryParagraph> = {},
): MemoryParagraph => ({
	id: "par-a",
	page: "pg",
	project: "pr",
	text: "Backups go to the share neod on the NAS.",
	links: [],
	level: "seen",
	outdated: false,
	facts: ["f1"],
	changedAt: Date.UTC(2026, 11, 5, 12),
	...over,
});

export const fact = (over: Partial<MemoryFact> = {}): MemoryFact => ({
	id: "f1",
	project: "pr",
	kind: "fact",
	text: "Backups go to the share neod on the NAS.",
	quote: null,
	level: "seen",
	state: "current",
	origin: "session",
	pinned: false,
	happenedAt: Date.UTC(2026, 11, 5, 12),
	endedAt: null,
	replaces: null,
	replacedBy: null,
	contradicts: null,
	source: {
		type: "session",
		session: "sess-1",
		number: 4,
		device: "dev-1",
		stored: true,
	},
	createdAt: Date.UTC(2026, 11, 5, 12),
	...over,
});

export const pageView = (
	over: Partial<MemoryPageView> = {},
): MemoryPageView => ({
	id: "pg",
	noteId: "note-pg",
	kind: "topic",
	project: null,
	title: "Backups",
	paragraphs: [paragraph({ id: "par-a" })],
	flags: [],
	removed: [],
	writtenAt: Date.UTC(2026, 11, 24, 2, 14),
	version: 1,
	sources: [fact()],
	linked: [],
	...over,
});

export const change = (
	over: Partial<MemoryPageChange> = {},
): MemoryPageChange => ({
	paragraph: "par-a",
	n: 1,
	at: Date.UTC(2026, 11, 5, 2, 4),
	writtenBy: "run",
	level: "seen",
	text: "Backups go to the share neod on the NAS.",
	before: null,
	current: false,
	gone: null,
	...over,
});

export const summary = (
	over: Partial<MemoryPageSummary> = {},
): MemoryPageSummary => ({
	id: "pg",
	noteId: "note-pg",
	kind: "topic",
	project: "pr",
	title: "Backups",
	paragraphs: 2,
	sources: 6,
	open: 0,
	changedAt: Date.UTC(2026, 11, 24, 2, 14),
	...over,
});

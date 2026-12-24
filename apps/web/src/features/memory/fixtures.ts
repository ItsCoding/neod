import type {
	MemoryComputer,
	MemoryConversation,
	MemoryProjectComputer,
	MemoryProjectDetail,
	MemoryViewRow,
} from "@neo/shared";

// Made-up data for the tests of the Memory app.

export const NOW = Date.parse("2026-12-23T10:14:00Z");
const MINUTE = 60_000;
export const DAY = 86_400_000;

export const computer = (
	over: Partial<MemoryComputer> = {},
): MemoryComputer => ({
	id: "d-laptop",
	name: "laptop",
	platform: "darwin",
	createdAt: NOW - 80 * DAY,
	lastSeenAt: NOW - 2 * MINUTE,
	waiting: 0,
	sends: ["p-invoice"],
	granted: [],
	removedAt: null,
	sessions: 2,
	bytes: 3_000_000,
	...over,
});

export const part = (
	over: Partial<MemoryProjectComputer> = {},
): MemoryProjectComputer => ({
	device: "d-laptop",
	answer: "yes",
	older: true,
	folder: "~/code/invoice-tool",
	sessions: 2,
	bytes: 3_000_000,
	keepPending: false,
	...over,
});

export const project = (
	over: Partial<MemoryProjectDetail> = {},
): MemoryProjectDetail => ({
	id: "p-invoice",
	name: "invoice-tool",
	repository: "git.example.com/user/invoice-tool",
	blocked: false,
	sameRepositoryAs: null,
	computers: [part()],
	sessions: 2,
	bytes: 3_000_000,
	lastAt: NOW - 60 * MINUTE,
	latest: [
		{
			id: "s-pdf",
			title: "PDF export cuts off the last line",
			device: "d-laptop",
			startedAt: NOW - DAY,
			lastAt: NOW - DAY + 30 * MINUTE,
			rows: 6,
			bytes: 2_000_000,
		},
	],
	...over,
});

export const row = (
	number: number,
	over: Partial<MemoryViewRow> = {},
): MemoryViewRow => ({
	uuid: `u-${number}`,
	number,
	at: NOW - DAY + number * MINUTE,
	kind: "message",
	text: `row ${number}`,
	...over,
});

export const conversation = (
	rows: MemoryViewRow[],
	over: Partial<MemoryConversation> = {},
): MemoryConversation => ({
	session: "s-pdf",
	title: "PDF export cuts off the last line",
	project: "p-invoice",
	device: "d-laptop",
	startedAt: NOW - DAY,
	lastAt: NOW - DAY + 30 * MINUTE,
	rows,
	next: null,
	...over,
});

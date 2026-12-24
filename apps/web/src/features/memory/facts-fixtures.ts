import type { MemoryStorage } from "@neo/shared";
import type { DrawStatus, FactRow } from "./facts-api";
import { DAY, NOW } from "./fixtures";

// Made-up facts and settings for the tests of the Memory app.

// `Object.assign`, not a spread: a partial spread would make every field it may carry optional
export const fact = (over: Partial<FactRow> = {}): FactRow =>
	Object.assign<FactRow, Partial<FactRow>>(
		{
			id: "f-hosts",
			project: "p-invoice",
			kind: "decision",
			text: "neod owns every host it publishes.",
			quote: "neod should own that host.",
			level: "said",
			state: "current",
			origin: "session",
			pinned: false,
			happenedAt: NOW - 2 * DAY,
			endedAt: null,
			replaces: null,
			replacedBy: null,
			contradicts: null,
			source: {
				type: "session",
				session: "s-pdf",
				number: 4,
				device: "d-laptop",
				stored: true,
			},
			createdAt: NOW - 2 * DAY,
			doubt: null,
		},
		over,
	);

export const storageInfo = (): MemoryStorage => ({
	sessions: 3,
	projects: 1,
	bytes: 240_000_000,
	indexBytes: 0,
	freeBytes: 212_000_000_000,
	nasFolder: null,
	settings: { keepMonths: 12, location: "disk" },
	move: null,
	rebuildPercent: null,
	index: {
		model: { state: "ready", doneBytes: 0, totalBytes: 0 },
		rowsLeft: 0,
		meaningLeft: 0,
		meaningTotal: 0,
		secondsLeft: null,
		paused: null,
		setAside: 0,
	},
	exportPercent: null,
});

export const drawStatus = (over: Partial<DrawStatus> = {}): DrawStatus =>
	Object.assign<DrawStatus, Partial<DrawStatus>>(
		{
			settings: {
				on: true,
				model: "claude-sonnet-5-5",
				limitUsd: 10,
				chats: true,
			},
			key: true,
			monthMicros: 1_840_000,
			state: "ready",
			waiting: 1,
			setAside: 0,
			lost: 0,
			lastAt: NOW - 10 * 60_000,
			since: Date.parse("2026-11-03T12:00:00Z"),
			failingSince: null,
			older: [],
		},
		over,
	);

import "@/test/locale-en-gb";
import type { ProcessHistoryTop, ProcessTimelineInput } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { answer, sample, share } from "./fixtures";
import {
	barShare,
	historyBar,
	historyShare,
	historyTop,
	historyUser,
	timeline,
} from "./history-fixtures";
import { ProcessesTab } from "./index";

const MB = 1_000_000;

const mocks = vi.hoisted(() => ({
	subscribe: vi.fn(),
	timeline: vi.fn(),
	top: vi.fn(),
	info: vi.fn(),
	unsubscribe: vi.fn(),
	// one function for all draws: the live list subscribes again when it changes
	confirm: vi.fn(),
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: (props: React.ComponentProps<"a">) => <a {...props} />,
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		processes: {
			overview: { subscribe: mocks.subscribe },
			timeline: { query: mocks.timeline },
			top: { query: mocks.top },
		},
		activity: { system: { query: vi.fn() } },
		host: { info: { query: mocks.info } },
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useConfirm: () => ({ requestConfirm: mocks.confirm }),
	useRetryAfterConfirm:
		() =>
		<T,>(run: () => Promise<T>) =>
			run(),
	ConfirmCancelledError: class extends Error {},
}));

/** Wednesday, half past two in the afternoon on the host, whose clock is UTC. */
const NOW = Date.UTC(2026, 11, 23, 14, 30, 20);
const TO = Date.UTC(2026, 11, 23, 14, 30);
const at = (hour: number, minute = 0) => Date.UTC(2026, 11, 23, hour, minute);

/** Bars over what was asked for, the last of them with traffic. */
function bars({ from, to, step }: ProcessTimelineInput) {
	const out = [];
	for (let start = from; start < to; start += step * 60_000)
		out.push(
			historyBar(start, step, {
				diskBytes: MB * step * 60,
				shares: [
					barShare("backups", {
						namedBytes: 3 * MB * step * 60,
						namedRequests: 600,
					}),
					barShare("media", { unnamedBytes: MB * step * 60 }),
				],
			}),
		);
	return timeline(out);
}

const TOP: ProcessHistoryTop = historyTop({
	recordedMinutes: 1440,
	recordedSeconds: 86_400,
	shareSeconds: 86_400,
	processSeconds: 86_400,
	shares: [
		historyShare("backups", {
			readBytes: 249 * MB,
			writeBytes: 13_000 * MB,
			requests: 90_000,
			neodChecks: 1440,
			likely: {
				program: "restic",
				app: { kind: "host", name: "Host", service: null },
				minutesOpen: 24,
			},
		}),
		historyShare("media", {
			requests: 31_840,
			neodChecks: 1440,
			openPrograms: ["jellyfin"],
		}),
	],
	users: [
		historyUser("restic", {
			command: "restic backup",
			readBytes: 18_000 * MB,
			writeBytes: 14_000 * MB,
			minutes: 24,
			nas: [
				{
					share: "backups",
					certainty: "likely",
					minutes: 24,
					files: [{ path: "/neo-host/data/3f/3f9a", place: "share" }],
					more: 212,
				},
			],
		}),
		historyUser("postgres", {
			app: { kind: "stack", name: "immich", service: "database" },
			processes: 8,
			writeBytes: 3_000 * MB,
			minutes: 1,
		}),
	],
});

let observers: { onData: (event: unknown) => void }[] = [];

/** The clock runs on from `from`: a frozen one would keep the waiting of the tests from ever ending. */
const realNow = Date.now.bind(Date);
function setClock(from: number) {
	const started = realNow();
	vi.spyOn(Date, "now").mockImplementation(() => from + realNow() - started);
}

beforeEach(() => {
	observers = [];
	setClock(NOW);
	mocks.info.mockReset().mockResolvedValue({ timeZone: "UTC" });
	mocks.timeline
		.mockReset()
		.mockImplementation(async (input: ProcessTimelineInput) => bars(input));
	mocks.top.mockReset().mockResolvedValue(TOP);
	mocks.unsubscribe.mockReset();
	mocks.subscribe
		.mockReset()
		.mockImplementation(
			(_input: unknown, observer: { onData: (event: unknown) => void }) => {
				observers.push(observer);
				return { unsubscribe: mocks.unsubscribe };
			},
		);
	mockViewport(true);
});
afterEach(() => vi.restoreAllMocks());

const part = (name: "Processes" | "NAS" | "History") =>
	within(screen.getByRole("group", { name: "Part" })).getByRole("button", {
		name,
	});
const chart = () =>
	screen.getByRole("group", { name: /^NAS traffic of this server over time/ });
const range = (name: string) =>
	within(screen.getByRole("group", { name: "Range" })).getByRole("button", {
		name,
	});
const users = () => screen.getByRole("table", { name: "Biggest users" });
const text = () => document.querySelector(".prc-history")?.textContent ?? "";

async function open() {
	const user = userEvent.setup();
	const view = render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retryDelay: 0 } } })
			}
		>
			<ProcessesTab />
		</QueryClientProvider>,
	);
	await user.click(part("History"));
	return { user, view };
}
const ready = () =>
	screen.findByText(
		"From Tue 22 Dec 14:30 to Wed 23 Dec 14:30 this server read 249 MB from and wrote 13 GB to the NAS.",
	);

describe("the History part", () => {
	it("asks for the last 24 hours, and no longer for the live list", async () => {
		await open();
		await ready();
		expect(range("Last 24 hours").getAttribute("aria-pressed")).toBe("true");
		expect(mocks.timeline).toHaveBeenCalledTimes(1);
		expect(mocks.timeline.mock.calls[0]?.[0]).toEqual({
			from: TO - 86_400_000,
			to: TO,
			step: 5,
		});
		expect(mocks.top).toHaveBeenCalledTimes(1);
		// alone: nothing else waits for it
		expect(mocks.top.mock.calls[0]).toEqual([
			{ from: TO - 86_400_000, to: TO },
			expect.objectContaining({ context: { skipBatch: true } }),
		]);
		expect(mocks.unsubscribe).toHaveBeenCalled();
		expect(mocks.subscribe).toHaveBeenCalledTimes(1);
	});

	it("shows the chart with what its parts mean, the sentence, the lines and the shares", async () => {
		await open();
		await ready();
		expect(screen.getByText("NAS traffic of this server, MB/s")).toBeTruthy();
		for (const word of [
			"Not named",
			"Not recorded",
			"Disk of this server",
			"Drag across the chart to choose a time.",
		])
			expect(text()).toContain(word);
		// nothing is unknown in these bars
		expect(text()).not.toContain("Not known");
		expect(text()).toContain(
			"restic (Host) on backups, with its files open in 24 minutes.",
		);
		expect(text()).toContain(
			"No data on media, but 30,400 requests for folder lists and file details. jellyfin had files open there.",
		);
		expect(text()).toContain(
			"backups: 249 MB read, 13 GB written, 90,000 requests (of these 1,440 neod checks)",
		);
		expect(text()).toContain(
			"neod keeps the 10 biggest users of each minute for 7 days, and up to 5 more with files on a moving share. Of a command line it keeps only the program, with a sub-command or script name where that is safe.",
		);
		expect(text()).not.toContain("The history starts");
	});

	it("lists the biggest users, and on a row what was seen of one", async () => {
		const { user } = await open();
		await ready();
		const rows = within(users()).getAllByRole("row").slice(1);
		expect(rows).toHaveLength(2);
		expect(rows[0]?.textContent).toBe(
			"▸resticrestic backupHost18 GB14 GB–backupsLikely cause",
		);
		expect(rows[1]?.textContent).toBe("▸postgres ×8immich › database–3.0 GB––");
		await user.click(within(users()).getByRole("button", { name: /restic/ }));
		expect(text()).toContain("Active in 24 minutes");
		expect(text()).toContain("Files seen");
		expect(text()).toContain("backups › /neo-host/data/3f/3f9a");
		expect(text()).toContain("and 212 more");
		// the row closes again, and a click anywhere on a row opens it
		await user.click(within(users()).getByRole("button", { name: /restic/ }));
		expect(text()).not.toContain("Files seen");
		await user.click(within(users()).getByText("immich › database"));
		expect(text()).toContain("Active in 1 minute");
		expect(text()).not.toContain("Files seen");
	});

	it("says for how long a program was likely or possible when the sentence does not name it", async () => {
		const use = (certainty: "likely" | "possible", minutes: number) => ({
			share: "backups",
			certainty,
			minutes,
			files: [],
			more: 0,
		});
		mocks.top.mockResolvedValue({
			...TOP,
			shares: [historyShare("backups", { readBytes: 249 * MB })],
			users: [
				historyUser("restic", { nas: [use("likely", 1)] }),
				historyUser("rsync", { nas: [use("possible", 24)] }),
			],
		});
		await open();
		await screen.findByRole("table", { name: "Biggest users" });
		const rows = within(users()).getAllByRole("row").slice(1);
		expect(rows[0]?.textContent).toContain("backupsLikely cause for 1 minute");
		expect(rows[1]?.textContent).toContain(
			"backupsPossible cause for 24 minutes",
		);
	});

	it("counts in requests without asking again", async () => {
		const { user } = await open();
		await ready();
		await user.click(screen.getByRole("button", { name: "Requests" }));
		expect(
			screen.getByText("NAS requests of this server, per minute"),
		).toBeTruthy();
		expect(text()).not.toContain("Disk of this server");
		expect(
			screen.getByRole("group", {
				name: /^NAS requests of this server over time/,
			}),
		).toBeTruthy();
		expect(mocks.timeline).toHaveBeenCalledTimes(1);
		expect(mocks.top).toHaveBeenCalledTimes(1);
	});

	it("asks for another range, and again for the same one when it is chosen again", async () => {
		const { user } = await open();
		await ready();
		await user.click(range("Last hour"));
		await vi.waitFor(() => expect(mocks.top).toHaveBeenCalledTimes(2));
		expect(mocks.timeline.mock.calls[1]?.[0]).toEqual({
			from: TO - 3_600_000,
			to: TO,
			step: 1,
		});
		setClock(NOW + 120_000);
		await user.click(range("Last hour"));
		await vi.waitFor(() => expect(mocks.timeline).toHaveBeenCalledTimes(3));
		expect(mocks.timeline.mock.calls[2]?.[0]).toMatchObject({
			to: TO + 120_000,
		});
	});

	it("chooses a time by dragging, and gives the whole range back", async () => {
		const { user } = await open();
		await ready();
		// jsdom lays nothing out: the chart is 320 px, its plot from 34 to 316, the day in 288 bars
		const x = (hour: number) =>
			34 + ((at(hour) - (TO - 86_400_000)) / 86_400_000) * 282 + 0.1;
		fireEvent.pointerDown(chart(), { clientX: x(3), button: 0 });
		fireEvent.pointerMove(chart(), { clientX: x(4) });
		fireEvent.pointerUp(chart(), { clientX: x(4) });
		expect(screen.getByText("Chosen: 03:00 to 04:05")).toBeTruthy();
		await screen.findByText(/^From 03:00 to 04:05 this server read/);
		expect(mocks.top.mock.calls[1]?.[0]).toEqual({
			from: at(3),
			to: at(4, 5),
		});
		// the bars stay: only the span is asked about
		expect(mocks.timeline).toHaveBeenCalledTimes(1);
		await user.click(
			screen.getByRole("button", { name: "Show the whole range" }),
		);
		expect(
			screen.getByText("Drag across the chart to choose a time."),
		).toBeTruthy();
		await ready();
		expect(mocks.top).toHaveBeenCalledTimes(2);
	});

	it("chooses with the keyboard, and asks once when the arrows are done", async () => {
		const { user } = await open();
		await ready();
		act(() => chart().focus());
		await user.keyboard("{Home}{ArrowRight}{Enter}");
		expect(screen.getByText(/^Chosen: /).textContent).toBe(
			"Chosen: 14:35 to 14:40",
		);
		await user.keyboard("{Shift>}{ArrowRight}{ArrowRight}{/Shift}{Enter}");
		expect(screen.getByText(/^Chosen: /).textContent).toBe(
			"Chosen: 14:35 to 14:50",
		);
		await screen.findByText(/^From 14:35 to 14:50 /);
		expect(mocks.top).toHaveBeenCalledTimes(2);
		await user.keyboard("{Escape}");
		expect(screen.queryByText(/^Chosen: /)).toBeNull();
	});

	it("says what a bar holds, and that a bar was not recorded", async () => {
		mocks.timeline.mockImplementation(async (input: ProcessTimelineInput) => {
			const made = bars(input);
			const first = made.bars[0];
			if (first)
				made.bars[0] = {
					...first,
					recordedSeconds: 0,
					shareSeconds: 0,
					shares: [],
				};
			return made;
		});
		const { user } = await open();
		await ready();
		act(() => chart().focus());
		await user.keyboard("{Home}");
		const tip = () => chart().querySelector(".ch-tip")?.textContent;
		expect(tip()).toBe("Tue 22 Dec, 14:30 to 14:35Not recorded");
		await user.keyboard("{ArrowRight}");
		expect(tip()).toContain("backups3.0 MB/s");
		expect(tip()).toContain("media1.0 MB/snot named 1.0 MB/s");
		expect(tip()).toContain("Disk1.0 MB/s");
		expect(chart().querySelectorAll("rect.prc-gap")).toHaveLength(1);
	});

	it("says in the tooltip that a bar was seen only in part", async () => {
		mocks.timeline.mockImplementation(async (input: ProcessTimelineInput) => {
			const made = bars(input);
			const first = made.bars[0];
			if (first)
				made.bars[0] = {
					...first,
					recordedMinutes: 3,
					recordedSeconds: 180,
					shareSeconds: 180,
					processSeconds: 180,
					shares: [],
				};
			return made;
		});
		const { user } = await open();
		await ready();
		act(() => chart().focus());
		await user.keyboard("{Home}");
		const tip = () => chart().querySelector(".ch-tip")?.textContent;
		// no traffic in the bar: without the words it would read as quiet
		expect(tip()).toContain("Seen only in part");
		await user.keyboard("{ArrowRight}");
		expect(tip()).not.toContain("Seen only in part");
	});

	it("says nothing in the tooltip of an amount too small to have a number", async () => {
		mocks.timeline.mockImplementation(async (input: ProcessTimelineInput) => {
			const made = bars(input);
			const first = made.bars[0];
			if (first)
				made.bars[0] = {
					...first,
					shares: [
						barShare("backups", { namedBytes: 3 * MB * 300, unknownBytes: 9 }),
						barShare("media", { unnamedBytes: 9 }),
					],
				};
			return made;
		});
		const { user } = await open();
		await ready();
		act(() => chart().focus());
		await user.keyboard("{Home}");
		expect(chart().querySelector(".ch-tip")?.textContent).toBe(
			"Tue 22 Dec, 14:30 to 14:35backups3.0 MB/sDisk1.0 MB/s",
		);
	});

	it("tells a bar without share counters from one that was not recorded", async () => {
		mocks.timeline.mockImplementation(async (input: ProcessTimelineInput) => {
			const made = bars(input);
			const first = made.bars[0];
			if (first) made.bars[0] = { ...first, shareSeconds: 0, shares: [] };
			return made;
		});
		const { user } = await open();
		await ready();
		act(() => chart().focus());
		await user.keyboard("{Home}");
		expect(chart().querySelector(".ch-tip")?.textContent).toBe(
			"Tue 22 Dec, 14:30 to 14:35Share counters not readDisk1.0 MB/s",
		);
	});

	it("never shows an old answer's numbers for a new time", async () => {
		const { user } = await open();
		await ready();
		mocks.top.mockReturnValue(new Promise(() => {}));
		act(() => chart().focus());
		await user.keyboard("{Home}{Enter}");
		await vi.waitFor(() => expect(mocks.top).toHaveBeenCalledTimes(2));
		expect(
			screen.getByText(/^From Tue 22 Dec 14:30 to Wed 23 Dec 14:30 /),
		).toBeTruthy();
		expect(screen.queryByText(/^From 14:30 to 14:35 /)).toBeNull();
		expect(document.querySelector(".prc-span")?.className).toContain(
			"prc-stale",
		);
	});

	it("says when the history starts, while the range reaches back further", async () => {
		mocks.timeline.mockImplementation(async (input: ProcessTimelineInput) => ({
			...bars(input),
			start: at(9),
		}));
		await open();
		await ready();
		expect(text()).toContain("The history starts Wed 23 Dec, 09:00.");
	});

	it("says that nothing was recorded, with the time, and names nobody", async () => {
		mocks.top.mockResolvedValue(
			historyTop({
				recordedMinutes: 0,
				recordedSeconds: 0,
				shareSeconds: 0,
				processSeconds: 0,
			}),
		);
		await open();
		await screen.findByText("Nothing was recorded in this time.");
		expect(text()).toContain("Tue 22 Dec 14:30 to Wed 23 Dec 14:30");
		expect(screen.queryByRole("table", { name: "Biggest users" })).toBeNull();
	});

	it("says of a bar that has grown too old that it is no longer kept", async () => {
		const { user } = await open();
		await ready();
		await user.click(range("Last 7 days"));
		await vi.waitFor(() => expect(mocks.timeline).toHaveBeenCalledTimes(2));
		await vi.waitFor(() => expect(mocks.top).toHaveBeenCalledTimes(2));
		// the chart is asked once and kept; an hour on, its first bar is past the 7 days
		setClock(NOW + 3_600_000);
		mocks.top.mockResolvedValue(
			historyTop({
				recordedMinutes: 0,
				recordedSeconds: 0,
				shareSeconds: 0,
				processSeconds: 0,
			}),
		);
		act(() => chart().focus());
		await user.keyboard("{Home}{Enter}");
		await screen.findByText("This time is older than the 7 days neod keeps.");
		expect(text()).not.toContain("Nothing was recorded");
	});

	it("says that it could not be read, and reads it again on request", async () => {
		mocks.timeline.mockRejectedValueOnce(
			trpcError("Database is busy", "INTERNAL", "INTERNAL_SERVER_ERROR"),
		);
		mocks.timeline.mockRejectedValueOnce(
			trpcError("Database is busy", "INTERNAL", "INTERNAL_SERVER_ERROR"),
		);
		const { user } = await open();
		await screen.findByText("The history could not be read");
		expect(text()).toContain("Database is busy");
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await screen.findByText("NAS traffic of this server, MB/s");
		await vi.waitFor(() => expect(chart()).toBeTruthy());
	});

	it("says it once when neither half could be read, and reads both again", async () => {
		const busy = () =>
			trpcError("Database is busy", "INTERNAL", "INTERNAL_SERVER_ERROR");
		mocks.timeline.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
		mocks.top.mockRejectedValueOnce(busy()).mockRejectedValueOnce(busy());
		const { user } = await open();
		await screen.findByRole("button", { name: "Try again" });
		await vi.waitFor(() => expect(text()).not.toContain("Reading the history"));
		expect(screen.getAllByText("The history could not be read")).toHaveLength(
			1,
		);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await ready();
		await vi.waitFor(() => expect(chart()).toBeTruthy());
	});

	it("asks again when a newer request took the place of its own", async () => {
		mocks.top.mockRejectedValueOnce(
			trpcError(
				"A newer request for the history took the place of this one",
				"CONFLICT",
				"CONFLICT",
			),
		);
		await open();
		await ready();
		expect(mocks.top).toHaveBeenCalledTimes(2);
	});

	it("keeps the range and the open row for the way back, without asking again", async () => {
		const { user } = await open();
		await ready();
		await user.click(within(users()).getByRole("button", { name: /restic/ }));
		await user.click(part("Processes"));
		await user.click(part("History"));
		expect(text()).toContain("Files seen");
		expect(mocks.top).toHaveBeenCalledTimes(1);
	});

	it("is cards and wide bars on a phone", async () => {
		mockViewport(false);
		const { user } = await open();
		await ready();
		expect(mocks.timeline.mock.calls[0]?.[0]).toMatchObject({ step: 30 });
		expect(screen.getByText("Tap a bar to choose a time.")).toBeTruthy();
		expect(screen.queryByRole("table")).toBeNull();
		await user.click(screen.getByRole("button", { name: /restic/ }));
		expect(text()).toContain("Read 18 GB");
		expect(text()).toContain("Files seen");
	});

	it("has no accessibility violations", async () => {
		const { user } = await open();
		await ready();
		await user.click(within(users()).getByRole("button", { name: /restic/ }));
		const desktop = await axe(document.body);
		expect(
			desktop.violations.map((v) => v.id).filter((id) => id !== "region"),
		).toEqual([]);
	});
});

describe("from the NAS part", () => {
	it("an idle NAS points to the History, which takes the focus", async () => {
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ProcessesTab />
			</QueryClientProvider>,
		);
		await user.click(part("NAS"));
		act(() => {
			observers.at(-1)?.onData(
				sample([], {
					answer: answer({ state: "idle" }),
					shares: [share("photos")],
				}),
			);
		});
		expect(screen.getByText(/Was it busy earlier\?/)).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Look at the History" }),
		);
		expect(document.activeElement).toBe(part("History"));
		await ready();
	});
});

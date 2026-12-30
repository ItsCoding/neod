import type { BoxView, JournalEntry, JournalPage } from "@neo/shared";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { draw, local, second } from "../power/fixtures";
import { LogsPage } from "./LogsPage";
import { LIVE_BOX_MS, LIVE_FOR_MS, LIVE_MS } from "./useJournal";

const access = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => access.value,
}));
const saved = vi.hoisted(() => ({ downloadText: vi.fn() }));
vi.mock("@/lib/download", () => saved);
const api = vi.hoisted(() => ({
	features: { list: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	ops: {
		journal: { read: { query: vi.fn() }, boots: { query: vi.fn() } },
		audit: {
			list: { query: vi.fn() },
			count: { query: vi.fn() },
			retention: { get: { query: vi.fn() } },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
// the other card of the page has its own tests
vi.mock("./AuditCard", () => ({ AuditCard: () => null }));

const { journal } = api.ops;
const BOX = second.id;
const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
let boxes: BoxView[];
let n = 0;

const entry = (more: Partial<JournalEntry> = {}): JournalEntry => {
	n += 1;
	return {
		cursor: `c${n}`,
		at: Date.UTC(2026, 11, 29, 12) - n * 1000,
		priority: 4,
		unit: "neo-caddy.service",
		identifier: "neo-caddy",
		pid: 812,
		boot: "0123456789abcdef0123456789abcdef",
		message: `line ${n}`,
		hidden: 0,
		cut: 0,
		...more,
	};
};
const page = (
	entries: JournalEntry[],
	more: Partial<JournalPage> = {},
): JournalPage => ({
	entries,
	more: false,
	stopped: null,
	lookedTo: null,
	older: "old-1",
	newer: "new-1",
	own: 0,
	...more,
});

beforeEach(() => {
	vi.resetAllMocks();
	vi.useFakeTimers({ shouldAdvanceTime: true });
	mockViewport(true);
	access.value = null;
	n = 0;
	boxes = [local];
	api.features.list.query.mockResolvedValue(["settings"]);
	api.host.info.query.mockResolvedValue({ hostname: "neo-host" });
	api.boxes.list.query.mockImplementation(async () => boxes);
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	journal.boots.query.mockResolvedValue({ boots: [] });
	journal.read.query.mockResolvedValue(page([entry(), entry()]));
});
afterEach(() => vi.useRealTimers());

const open = (address = "/settings/logs") =>
	draw(
		"/settings/logs",
		({ box, source }) => <LogsPage box={box} source={source} />,
		address,
	);
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const asked = (nth = -1) => journal.read.query.mock.calls.at(nth)?.[0].read;
const list = () => screen.findByRole("list", { name: /^System log/ });

describe("the system's log", () => {
	it("begins with neod's services, warnings and errors, the last 24 hours, in a request of its own", async () => {
		const { container } = open();
		expect(within(await list()).getAllByRole("listitem")).toHaveLength(2);
		const [input, options] = journal.read.query.mock.calls[0] ?? [];
		expect(input).toMatchObject({
			box: "local",
			read: { source: "neo-all", priority: 4, limit: 200 },
		});
		expect(options).toMatchObject({ context: { skipBatch: true } });
		expect(screen.getByText("2 lines, newest first")).toBeTruthy();
		expect(screen.getByText(/can still hold private things/)).toBeTruthy();
		vi.useRealTimers();
		expect((await axe(container)).violations).toEqual([]);
	});

	it("begins with the service whose log was asked for, less serious lines too", async () => {
		open("/settings/logs?source=caddy");
		await list();
		expect(asked()).toMatchObject({ source: "caddy", priority: 6 });
	});

	it("has no source on a box that only this server has", async () => {
		boxes = [local, second];
		open(`/settings/logs?box=${BOX}&source=caddy`);
		await list();
		expect(asked()).toMatchObject({ source: "neo-all" });
		expect(screen.queryByRole("option", { name: "HTTPS gateway" })).toBeNull();
		expect(screen.getByRole("option", { name: "Kernel" })).toBeTruthy();
	});

	it("asks anew for another source, level or time", async () => {
		journal.boots.query.mockResolvedValue({
			boots: [{ offset: -1, id: "", first: 0, last: 0 }],
		});
		open();
		await list();
		await user.selectOptions(screen.getByLabelText("From"), "kernel");
		await waitFor(() => expect(asked()).toMatchObject({ source: "kernel" }));
		await user.selectOptions(screen.getByLabelText("How serious"), "3");
		await waitFor(() => expect(asked()).toMatchObject({ priority: 3 }));
		await user.selectOptions(screen.getByLabelText("Time"), "previous");
		await waitFor(() => expect(asked()).toMatchObject({ boot: -1 }));
	});

	it("does not offer the start before when it is not kept", async () => {
		open();
		await list();
		const option = screen.getByRole("option", {
			name: "The start before (not kept here)",
		}) as HTMLOptionElement;
		expect(option.disabled).toBe(true);
	});

	it("opens a line with all of it, and says what was hidden or cut", async () => {
		journal.read.query.mockResolvedValue(
			page([entry({ message: "token=[hidden]", hidden: 1, cut: 3120 })]),
		);
		open();
		const line = within(await list()).getByRole("button");
		expect(line.getAttribute("aria-expanded")).toBe("false");
		line.focus();
		await user.keyboard("{Enter}");
		expect(line.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("neo-caddy.service")).toBeTruthy();
		expect(
			screen.getByText("1 value that looked like a secret was hidden."),
		).toBeTruthy();
		expect(
			screen.getByText("3,120 more characters are not shown."),
		).toBeTruthy();
	});

	it("saves the lines on the page, and asks nothing for it", async () => {
		open();
		await list();
		await user.click(screen.getByRole("button", { name: "Download" }));
		const [name, text] = saved.downloadText.mock.calls[0] ?? [];
		expect(name).toMatch(/^neod-log-neo-host-\d{4}-\d\d-\d\d-\d{4}\.txt$/);
		expect(text.trim().split("\n")).toHaveLength(2);
		expect(journal.read.query).toHaveBeenCalledTimes(1);
	});

	it("goes back from where the last reading ended, never from a row", async () => {
		journal.read.query
			.mockResolvedValueOnce(page([entry()], { more: true, older: "o1" }))
			.mockResolvedValueOnce(page([entry()], { more: false, older: "o2" }));
		open();
		await user.click(
			await screen.findByRole("button", { name: "Show older lines" }),
		);
		expect(await screen.findByText("2 lines, newest first")).toBeTruthy();
		expect(asked()).toMatchObject({ beforeCursor: "o1" });
		expect(screen.getByText("That is all of it for this time.")).toBeTruthy();
	});

	describe("a search that takes more than one reading", () => {
		type Step = {
			answer: (entries: JournalEntry[], more?: Partial<JournalPage>) => void;
			fail: (why: string) => void;
			signal: AbortSignal;
			from: string | undefined;
		};
		let steps: Step[];
		let cursor = 0;
		/** Every reading waits until the test answers it; without more said, it ended early and there is more. */
		const held = () => {
			steps = [];
			journal.read.query.mockImplementation(
				({ read }, { signal }) =>
					new Promise((resolve, reject) => {
						steps.push({
							answer: (entries, more) => {
								cursor += 1;
								resolve(
									page(entries, {
										more: true,
										stopped: "rows",
										lookedTo: Date.UTC(2026, 11, 28, 9) - cursor * 3_600_000,
										older: `s${cursor}`,
										...more,
									}),
								);
							},
							fail: (why) => reject(new Error(why)),
							signal,
							from: read.beforeCursor,
						});
					}),
			);
		};
		const search = async () => {
			cursor = 0;
			const drawn = open();
			await list();
			held();
			await user.type(screen.getByLabelText("Search"), "certificate{Enter}");
			await waitFor(() => expect(steps).toHaveLength(1));
			return drawn;
		};
		const step = async (nth: number, ...args: Parameters<Step["answer"]>) => {
			await waitFor(() => expect(steps).toHaveLength(nth));
			await act(async () => steps[nth - 1]?.answer(...args));
		};
		const many = (count: number) =>
			Array.from({ length: count }, () => entry());
		const goOn = () => screen.queryByRole("button", { name: "Go on looking" });
		const stop = () => screen.queryByRole("button", { name: "Stop" });

		it("goes on by itself, one after the other, says how far it is, and shows what it finds at once", async () => {
			await search();
			await step(1, []);
			await waitFor(() => expect(steps).toHaveLength(2));
			expect(steps[1]?.from).toBe("s1");
			expect(
				screen.getByText(
					/^Nothing found yet\. Looked back to .+ Still looking\.$/,
				),
			).toBeTruthy();
			// not "nothing there": it has not been looked everywhere
			expect(screen.queryByText("No lines match")).toBeNull();
			expect(stop()).toBeTruthy();
			expect(goOn()).toBeNull();
			await pass(5000);
			expect(steps).toHaveLength(2);
			await step(2, [entry({ message: "certificate expired" })]);
			expect(await screen.findByText("certificate expired")).toBeTruthy();
			await waitFor(() => expect(steps).toHaveLength(3));
			expect(steps[2]?.from).toBe("s2");
			// the end of the time that was asked for
			await step(3, [], { more: false, stopped: null });
			expect(
				await screen.findByText("That is all of it for this time."),
			).toBeTruthy();
			expect(stop()).toBeNull();
			await pass(1000);
			expect(steps).toHaveLength(3);
		});

		it("Stop ends the reading, and Go on looking takes it up from there", async () => {
			await search();
			await step(1, []);
			await waitFor(() => expect(steps).toHaveLength(2));
			await user.click(stop() as HTMLElement);
			await waitFor(() => expect(steps[1]?.signal.aborted).toBe(true));
			expect(
				await screen.findByText(/^Nothing found yet\. Looked back to/),
			).toBeTruthy();
			expect(screen.queryByText(/Still looking/)).toBeNull();
			await pass(1000);
			expect(steps).toHaveLength(2);
			await user.click(goOn() as HTMLElement);
			await waitFor(() => expect(steps).toHaveLength(3));
			expect(steps[2]?.from).toBe("s1");
			await step(3, []);
			await waitFor(() => expect(steps).toHaveLength(4));
		});

		it("stops when the first page of hits is full, and then at the next one", async () => {
			await search();
			await step(1, many(150));
			await step(2, many(60));
			expect(await screen.findByText("210 lines, newest first")).toBeTruthy();
			await pass(1000);
			expect(steps).toHaveLength(2);
			await user.click(goOn() as HTMLElement);
			await step(3, many(150));
			await step(4, many(40));
			await waitFor(() => expect(goOn()).toBeTruthy());
			expect(steps).toHaveLength(4);
		});

		it("stops after three minutes", async () => {
			await search();
			await step(1, []);
			for (let nth = 2; nth <= 5; nth++) {
				await waitFor(() => expect(steps).toHaveLength(nth));
				await pass(50_000);
				await step(nth, []);
			}
			await waitFor(() => expect(goOn()).toBeTruthy());
			await pass(1000);
			expect(steps).toHaveLength(5);
		});

		it("stops when the page is hidden, and does not begin again by itself", async () => {
			await search();
			await step(1, []);
			await waitFor(() => expect(steps).toHaveLength(2));
			const seen = vi
				.spyOn(document, "visibilityState", "get")
				.mockReturnValue("hidden");
			act(() => void document.dispatchEvent(new Event("visibilitychange")));
			await waitFor(() => expect(steps[1]?.signal.aborted).toBe(true));
			seen.mockReturnValue("visible");
			act(() => void document.dispatchEvent(new Event("visibilitychange")));
			await waitFor(() => expect(goOn()).toBeTruthy());
			await pass(1000);
			expect(steps).toHaveLength(2);
			seen.mockRestore();
		});

		it("ends with its filter, and with the page", async () => {
			const { unmount } = await search();
			await step(1, []);
			await waitFor(() => expect(steps).toHaveLength(2));
			await user.selectOptions(screen.getByLabelText("How serious"), "3");
			await waitFor(() => expect(steps).toHaveLength(3));
			expect(steps[1]?.signal.aborted).toBe(true);
			expect(asked()).toMatchObject({ priority: 3, grep: "certificate" });
			expect(steps[2]?.from).toBeUndefined();
			// the new one goes on by itself too
			await step(3, []);
			await waitFor(() => expect(steps).toHaveLength(4));
			unmount();
			await waitFor(() => expect(steps[3]?.signal.aborted).toBe(true));
		});

		it("says why it did not get further, and can be told to go on", async () => {
			await search();
			await step(1, []);
			await waitFor(() => expect(steps).toHaveLength(2));
			await act(async () => steps[1]?.fail("The root helper does not answer"));
			expect(
				await screen.findByText("The root helper does not answer"),
			).toBeTruthy();
			await pass(1000);
			expect(steps).toHaveLength(2);
			await user.click(goOn() as HTMLElement);
			await waitFor(() => expect(steps).toHaveLength(3));
			expect(screen.queryByText("The root helper does not answer")).toBeNull();
		});
	});

	it("gives up a reading as soon as something else is asked for, or the page is left", async () => {
		const { unmount } = open();
		await list();
		const signal = (nth = -1): AbortSignal =>
			journal.read.query.mock.calls.at(nth)?.[1].signal;
		journal.read.query.mockImplementation(() => new Promise(() => {}));
		await user.selectOptions(screen.getByLabelText("From"), "kernel");
		await waitFor(() => expect(asked()).toMatchObject({ source: "kernel" }));
		const kernel = signal();
		expect(kernel.aborted).toBe(false);
		await user.selectOptions(screen.getByLabelText("How serious"), "3");
		await waitFor(() => expect(asked()).toMatchObject({ priority: 3 }));
		expect(kernel.aborted).toBe(true);
		const last = signal();
		expect(last.aborted).toBe(false);
		unmount();
		await waitFor(() => expect(last.aborted).toBe(true));
	});

	it("going on with a search ends with its filter, and the next list does not wait for it", async () => {
		const more = { more: true, stopped: "rows" as const, older: "o1" };
		journal.read.query.mockResolvedValue(page([entry()], more));
		open();
		const go = () => screen.findByRole("button", { name: "Go on looking" });
		await go();
		journal.read.query.mockImplementationOnce(() => new Promise(() => {}));
		await user.click(await go());
		await waitFor(() => expect(asked()).toMatchObject({ beforeCursor: "o1" }));
		const signal = journal.read.query.mock.calls.at(-1)?.[1].signal;
		await user.selectOptions(screen.getByLabelText("How serious"), "3");
		await waitFor(() => expect(asked()).toMatchObject({ priority: 3 }));
		expect(signal.aborted).toBe(true);
		expect((await go()).getAttribute("aria-busy")).not.toBe("true");
		expect(screen.queryByText("Older lines could not be read")).toBeNull();
	});

	it("offers everything of the last day where nothing matches", async () => {
		journal.read.query.mockResolvedValue(page([]));
		open();
		await screen.findByText("No lines match");
		await user.click(
			screen.getByRole("button", {
				name: "Show everything of the last 24 hours",
			}),
		);
		await waitFor(() => expect(asked()).toMatchObject({ priority: 7 }));
	});

	it("says why it could not be read, and tries again", async () => {
		journal.read.query.mockRejectedValueOnce(
			new Error("The root helper does not answer"),
		);
		open();
		await screen.findByText("The root helper does not answer");
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(await list()).toBeTruthy();
	});

	it("says how many lines of neod's own connection to a box are left out", async () => {
		boxes = [local, second];
		journal.read.query.mockResolvedValue(page([entry()], { own: 12 }));
		open(`/settings/logs?box=${BOX}`);
		expect(
			await screen.findByText(/^12 lines about neod's own connection/),
		).toBeTruthy();
	});
});

describe("live", () => {
	const follow = () => user.click(screen.getByRole("switch", { name: "Live" }));

	it("asks for what is newer and puts it on top", async () => {
		open();
		await list();
		journal.read.query.mockResolvedValue(
			page([entry({ message: "just now" })], { newer: "new-2" }),
		);
		await follow();
		await screen.findByText("just now");
		expect(asked(1)).toMatchObject({ afterCursor: "new-1" });
		const rows = within(await list()).getAllByRole("listitem");
		expect(rows[0]?.textContent).toContain("just now");
		journal.read.query.mockResolvedValue(page([], { newer: "new-2" }));
		await pass(LIVE_MS + 100);
		expect(asked()).toMatchObject({ afterCursor: "new-2" });
	});

	it("is one reading for two windows that follow the same log", async () => {
		draw("/settings/logs", () => (
			<>
				<LogsPage />
				<LogsPage />
			</>
		));
		await waitFor(() =>
			expect(screen.getAllByRole("list", { name: "System log" })).toHaveLength(
				2,
			),
		);
		expect(journal.read.query).toHaveBeenCalledTimes(1);
		journal.read.query.mockResolvedValue(page([], { newer: "new-1" }));
		for (const live of screen.getAllByRole("switch", { name: "Live" }))
			await user.click(live);
		const before = journal.read.query.mock.calls.length;
		await pass(5 * LIVE_MS);
		const during = journal.read.query.mock.calls.length - before;
		expect(during).toBeGreaterThanOrEqual(4);
		expect(during).toBeLessThanOrEqual(6);
	});

	it("asks a box less often, and pauses after a quarter of an hour", async () => {
		boxes = [local, second];
		journal.read.query.mockResolvedValue(
			page([], { newer: "new-1", more: false }),
		);
		open(`/settings/logs?box=${BOX}`);
		await screen.findByText("No lines match");
		await follow();
		const before = journal.read.query.mock.calls.length;
		await pass(4 * LIVE_BOX_MS);
		expect(journal.read.query.mock.calls.length - before).toBeLessThanOrEqual(
			5,
		);
		await pass(LIVE_FOR_MS);
		expect(
			await screen.findByText("Live was paused after 15 minutes"),
		).toBeTruthy();
		const paused = journal.read.query.mock.calls.length;
		await pass(4 * LIVE_BOX_MS);
		expect(journal.read.query.mock.calls.length).toBe(paused);
	});

	it("is not there for a time that is over", async () => {
		open();
		await list();
		await user.selectOptions(screen.getByLabelText("Time"), "between");
		const live = screen.getByRole("switch", {
			name: "Live",
		}) as HTMLInputElement;
		expect(live.disabled).toBe(true);
		expect(screen.queryByRole("button", { name: /newer lines/ })).toBeNull();
	});
});

describe("where there is no log to show", () => {
	it("says the sentence on a network that may only look, and asks for nothing", async () => {
		access.value = { network: "tailscale", levels: { settings: "view" } };
		open();
		expect(
			await screen.findByText(
				"Not available from here. Logs can hold private details; open this page from a network where you can change Settings.",
			),
		).toBeTruthy();
		expect(journal.read.query).not.toHaveBeenCalled();
	});

	it("says that a box that is away has its log with it", async () => {
		boxes = [local, { ...second, link: "offline" }];
		open(`/settings/logs?box=${BOX}`);
		expect(
			await screen.findByText(
				"box-2 does not answer, so its log cannot be read.",
			),
		).toBeTruthy();
		expect(journal.read.query).not.toHaveBeenCalled();
	});
});

describe("on a phone", () => {
	it("has the filters behind one button that says how many are changed", async () => {
		mockViewport(false);
		open("/settings/logs?source=caddy");
		await list();
		expect(screen.queryByLabelText("How serious")).toBeNull();
		await user.click(
			screen.getByRole("button", { name: "Filters (3 changed)" }),
		);
		const sheet = await screen.findByRole("dialog", {
			name: "What of the log is shown",
		});
		expect(within(sheet).getByLabelText("How serious")).toBeTruthy();
	});

	const sheetOf = async () => {
		await list();
		await user.click(screen.getByRole("button", { name: /^Filters/ }));
		return screen.findByRole("dialog", { name: "What of the log is shown" });
	};

	it("Show applies a search that was typed", async () => {
		mockViewport(false);
		open();
		const sheet = await sheetOf();
		await user.type(within(sheet).getByLabelText("Search"), "certificate");
		await user.click(within(sheet).getByRole("button", { name: "Show" }));
		await waitFor(() => expect(asked()).toMatchObject({ grep: "certificate" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("Show applies a time and a search together, and stays open while the time is wrong", async () => {
		mockViewport(false);
		open();
		const sheet = await sheetOf();
		await user.selectOptions(within(sheet).getByLabelText("Time"), "between");
		const show = within(sheet).getByRole("button", { name: "Show" });
		const [from, to] = [
			sheet.querySelector("[id$=-from]"),
			sheet.querySelector("[id$=-to]"),
		];
		fireEvent.change(from as Element, {
			target: { value: "2026-12-20T10:00" },
		});
		fireEvent.change(to as Element, { target: { value: "2026-12-20T09:00" } });
		await user.type(within(sheet).getByLabelText("Search"), "certificate");
		const before = journal.read.query.mock.calls.length;
		await user.click(show);
		expect(
			within(sheet).getByText("The end has to be after the beginning."),
		).toBeTruthy();
		expect(journal.read.query).toHaveBeenCalledTimes(before);
		fireEvent.change(to as Element, { target: { value: "2026-12-20T11:00" } });
		await user.click(show);
		await waitFor(() =>
			expect(asked()).toMatchObject({
				grep: "certificate",
				since: Math.floor(new Date("2026-12-20T10:00").getTime() / 1000),
				until: Math.floor(new Date("2026-12-20T11:00").getTime() / 1000),
			}),
		);
	});

	it("Show this time applies a search that was typed", async () => {
		mockViewport(false);
		open();
		const sheet = await sheetOf();
		await user.selectOptions(within(sheet).getByLabelText("Time"), "between");
		await user.type(within(sheet).getByLabelText("Search"), "certificate");
		await user.click(
			within(sheet).getByRole("button", { name: "Show this time" }),
		);
		await waitFor(() => expect(asked()).toMatchObject({ grep: "certificate" }));
	});
});

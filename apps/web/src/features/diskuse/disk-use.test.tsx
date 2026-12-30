import type { DiskUseRow, DiskUseView } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { formatDate, formatShortDate, formatTime } from "@/lib/format";
import { trpcError } from "@/test/errors";
import { renderNative } from "@/test/render-native";
import { rangeWords } from "./format";

// Activity > Disk use: the sentence, the table and the list, what each kind of row opens to, the ranges and the box switch,
// the first day, a box that is away, and names as a box may send them.

const api = vi.hoisted(() => ({
	host: { info: { query: vi.fn() } },
	machines: {
		list: { query: vi.fn() },
		watch: { subscribe: vi.fn() },
		storage: { get: { query: vi.fn() } },
	},
	boxes: { list: { query: vi.fn() } },
	activity: {
		live: { subscribe: vi.fn() },
		boxes: { query: vi.fn() },
		diskUse: { query: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const FEATURES = [
	"home",
	"activity",
	"machines",
	"docker",
	"terminal",
	"terminal.vms",
	"settings",
] as const;
const GB = 1e9;
const BOX = "box-00000b02";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** 24 Dec 2026, 14:20 UTC. */
const NOW = Date.UTC(2026, 11, 24, 14, 20);

const row = (
	kind: DiskUseRow["kind"],
	name: string,
	written: number,
	read = 0,
	parts: [string, number, number][] = [],
): DiskUseRow => ({
	id: `${kind}:${name}`,
	kind,
	name,
	writtenBytes: written * GB,
	readBytes: read * GB,
	parts: parts.map(([part, w, r]) => ({
		name: part,
		writtenBytes: w * GB,
		readBytes: r * GB,
	})),
});

const ROWS = [
	row("machine", "build-vm", 12.4, 4.1),
	row("stack", "photos", 8.6, 9.8, [
		["photos-db-1", 6, 2],
		["photos-server-1", 2.6, 7.8],
	]),
	row("panel", "neod", 4.8, 1.1, [["neo-helper", 4.8, 1.1]]),
	row("program", "systemd-journald", 2.6, 0.01),
	row("ended", "Ended containers and builds", 1.5, 0.2),
	row("system", "Not from one app", 0.8, 0.1),
];

function view(over: Partial<DiskUseView> = {}): DiskUseView {
	const rows = over.rows ?? ROWS;
	const small = over.small ?? null;
	const sum = (field: "writtenBytes" | "readBytes") =>
		rows.reduce((a, r) => a + r[field], small?.[field] ?? 0);
	return {
		box: "local",
		range: "today",
		at: NOW,
		since: NOW - 10 * DAY,
		firstDayOnly: false,
		away: null,
		boxes: [{ box: "local", name: "neo-host", color: "#4f95ff" }],
		rows,
		small,
		readBytes: sum("readBytes"),
		writtenBytes: sum("writtenBytes"),
		drives: [{ key: "0123456789abcdef", title: "NVMe SSD 1 TB", lifeDays: 90 }],
		...over,
	};
}

/** The computers of the page's switch, as `activity.boxes` says them. */
const computers = (boxes: DiskUseView["boxes"]) =>
	api.activity.boxes.query.mockResolvedValue(
		boxes.map((b) => ({ ...b, state: "live", since: null, lastAt: null })),
	);

/** What the server says, for whatever box and range is asked. */
function answer(over: Partial<DiskUseView> = {}) {
	api.activity.diskUse.query.mockImplementation(
		async (input: { box: string; range: DiskUseView["range"] }) =>
			view({
				box: input.box as DiskUseView["box"],
				range: input.range,
				...over,
			}),
	);
}

const TWO_BOXES: DiskUseView["boxes"] = [
	{ box: "local", name: "neo-host", color: "#4f95ff" },
	{ box: BOX, name: "box-2", color: "#c78bff" },
];

afterEach(() => {
	vi.useRealTimers();
});

beforeEach(() => {
	// the dates the page words are relative to today
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	vi.resetAllMocks();
	localStorage.clear();
	api.host.info.query.mockResolvedValue({
		hostname: "neo-host",
		os: "debian",
		timeZone: "UTC",
	});
	api.activity.live.subscribe.mockReturnValue({ unsubscribe() {} });
	api.machines.watch.subscribe.mockReturnValue({ unsubscribe() {} });
	api.machines.list.query.mockResolvedValue([
		{ name: "build-vm", box: "local" },
	]);
	api.boxes.list.query.mockResolvedValue([]);
	computers([{ box: "local", name: "neo-host", color: "#4f95ff" }]);
	answer();
});

async function open(
	href = "/activity/use",
	device: "desktop" | "phone" = "desktop",
) {
	const rendered = renderNative(href, { device, features: FEATURES });
	const frame =
		device === "desktop"
			? await screen.findByRole("region", { name: /^Activity/ })
			: await screen.findByTestId("phone-shell");
	return { ...rendered, frame };
}

const table = (frame: HTMLElement) =>
	within(frame).findByRole("table", { name: "Disk use by app" });
const list = (frame: HTMLElement) =>
	within(frame).findByRole("list", { name: "Disk use by app" });
/** The names of the listed rows, in the order shown. */
const names = (scope: HTMLElement) =>
	[...scope.querySelectorAll("[data-row] .name-2 b")].map((b) => b.textContent);
const opener = (scope: HTMLElement, name: string) =>
	within(scope).getByRole("button", { name: new RegExp(`^${name}`) });

describe("Activity > Disk use", () => {
	it("says who wrote the most, and lists the apps by what they wrote", async () => {
		const { frame } = await open();
		const all = await table(frame);
		expect(names(all)).toEqual([
			"build-vm",
			"photos",
			"neod",
			"systemd-journald",
			"Ended containers and builds",
			"Not from one app",
		]);
		expect(frame.querySelector(".use-say p")?.textContent).toBe(
			"build-vm wrote the most today: about 12 GB of 31 GB.",
		);
		const first = all.querySelector("[data-row]") as HTMLElement;
		expect(first.textContent).toBe("▸build-vmMachine40 %12.4 GB4.1 GB");
		expect(
			within(all).getByRole("row", { name: /^All together/ }).textContent,
		).toBe("All together30.7 GB15.3 GB");
		expect(
			within(frame).getByText(
				/Written and read on the drives of neo-host, added together\. NAS shares are not counted/,
			),
		).toBeTruthy();
		expect(frame.textContent).toContain(
			`neod has counted since ${formatShortDate(NOW - 10 * DAY, "UTC")}.`,
		);
		// one computer: nothing to switch
		expect(within(frame).queryByRole("group", { name: "Box" })).toBeNull();
		expect((await axe(frame)).violations).toEqual([]);
	});

	it("names each row by its app, for moving through the numbers", async () => {
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		expect(
			within(all).getByRole("rowheader", { name: /^build-vm/ }),
		).toBeTruthy();
		await user.click(opener(all, "photos"));
		expect(
			within(all).getByRole("rowheader", { name: "photos-db-1" }),
		).toBeTruthy();
	});

	it("says it differently when one app wrote more than half", async () => {
		answer({ rows: [row("machine", "build-vm", 160), ...ROWS.slice(1)] });
		const { frame } = await open();
		await table(frame);
		expect(frame.querySelector(".use-say p")?.textContent).toBe(
			"build-vm wrote about 160 GB of the 178 GB written today.",
		);
	});

	it.each([
		["ended", "Ended containers and builds"],
		["host", "Other programs of the host"],
		["system", "Not from one app"],
	] as const)(
		"does not say an app wrote the most when the %s row wrote more",
		async (kind, name) => {
			answer({
				rows: [row(kind, name, 50), row("stack", "immich", 1.4)],
			});
			const { frame } = await open();
			await table(frame);
			expect(frame.querySelector(".use-say p")?.textContent).toBe(
				"immich wrote the most of any app today: about 1.4 GB of 51 GB.",
			);
		},
	);

	it("sorts by name and by what was read, and keeps that across ranges", async () => {
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		await user.click(within(all).getByRole("button", { name: "Read" }));
		expect(names(all).slice(0, 2)).toEqual(["photos", "build-vm"]);
		expect(
			within(all)
				.getByRole("columnheader", { name: "Read" })
				.getAttribute("aria-sort"),
		).toBe("descending");
		await user.click(within(all).getByRole("button", { name: "App" }));
		expect(names(all)[0]).toBe("build-vm");
		expect(names(all).at(-1)).toBe("systemd-journald");

		await user.click(within(frame).getByRole("button", { name: "7 days" }));
		await waitFor(() =>
			expect(api.activity.diskUse.query).toHaveBeenLastCalledWith({
				box: "local",
				range: "7",
			}),
		);
		await waitFor(() =>
			expect(frame.querySelector(".use-say p")?.textContent).toContain(
				"in the last 7 days",
			),
		);
		// still by name: the default order would put "Not from one app" last
		expect(names(await table(frame)).at(-1)).toBe("systemd-journald");
	});

	it("opens a stack to its containers and neod to its units, by the keyboard", async () => {
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		const photos = opener(all, "photos");
		expect(photos.getAttribute("aria-expanded")).toBe("false");
		photos.focus();
		await user.keyboard("{Enter}");
		expect(photos.getAttribute("aria-expanded")).toBe("true");
		expect(within(all).getByText("photos-db-1")).toBeTruthy();
		expect(within(all).getByText("photos-server-1")).toBeTruthy();
		await user.keyboard("{Enter}");
		expect(within(all).queryByText("photos-db-1")).toBeNull();

		await user.click(opener(all, "neod"));
		expect(within(all).getByText("the root helper")).toBeTruthy();
	});

	it.each([
		[
			"Ended containers and builds",
			"Containers and image builds that have finished. neod still knows what they wrote, but no longer which was which.",
		],
		[
			"Not from one app",
			"The file system’s own notes and other writes that no single app caused.",
		],
		["systemd-journald", "This is one program. There is nothing more inside."],
	])("explains the row %s", async (name, text) => {
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		await user.click(opener(all, name));
		expect(within(all).getByText(text)).toBeTruthy();
	});

	it("explains the other programs of a host without counters, a lone container and the signed-in users", async () => {
		answer({
			rows: [
				row("host", "Other programs of the host", 3),
				row("container", "one-off", 2),
				row("program", "Signed-in users", 1),
			],
		});
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		for (const [name, text] of [
			["Other programs", /have no counter of their own/],
			["one-off", /one container that belongs to no stack/],
			["Signed-in users", /terminals included/],
		] as const) {
			await user.click(opener(all, name));
			expect(within(all).getByText(text)).toBeTruthy();
		}
	});

	it("sends from a machine to its terminal", async () => {
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		await user.click(opener(all, "build-vm"));
		expect(
			within(all).getByText(
				"neod sees a machine only as a whole. To find the program that writes, look inside the machine.",
			),
		).toBeTruthy();
		const link = await within(all).findByRole("link", {
			name: "Open terminal of build-vm",
		});
		expect(link.getAttribute("href")).toBe("/terminal/new?target=build-vm");
	});

	it("offers no terminal for a machine that is not there any more", async () => {
		api.machines.list.query.mockResolvedValue([
			// the same name on the other box is another machine
			{ name: "build-vm", box: BOX },
		]);
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		await user.click(opener(all, "build-vm"));
		await waitFor(() => expect(api.machines.list.query).toHaveBeenCalled());
		expect(within(all).queryByRole("link")).toBeNull();
	});

	it("folds the small ones into one line that names them", async () => {
		answer({
			small: {
				count: 7,
				writtenBytes: 0.2 * GB,
				readBytes: 0,
				names: ["cron", "chrony", "dbus"],
			},
		});
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		expect(names(all).at(-1)).toBe("7 smaller ones");
		await user.click(opener(all, "7 smaller ones"));
		expect(
			within(all).getByText("cron, chrony, dbus and 4 more."),
		).toBeTruthy();
		// it stays last however the list is sorted
		await user.click(within(all).getByRole("button", { name: "App" }));
		expect(names(all).at(-1)).toBe("7 smaller ones");
	});

	it("opens the row the sentence names and puts the focus on it", async () => {
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		await user.click(
			within(frame).getByRole("button", { name: "Show build-vm" }),
		);
		const button = opener(all, "build-vm");
		expect(button.getAttribute("aria-expanded")).toBe("true");
		expect(document.activeElement).toBe(button);
	});

	it("switches the box, and marks the one that is shown", async () => {
		computers(TWO_BOXES);
		answer({ boxes: TWO_BOXES });
		const user = userEvent.setup();
		const { frame } = await open();
		await table(frame);
		const boxes = await within(frame).findByRole("group", { name: "Box" });
		expect(
			within(boxes)
				.getByRole("button", { name: "neo-host" })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await user.click(within(boxes).getByRole("button", { name: "box-2" }));
		await waitFor(() =>
			expect(api.activity.diskUse.query).toHaveBeenLastCalledWith({
				box: BOX,
				range: "today",
			}),
		);
		expect(
			await within(frame).findByText(/on the drives of box-2/),
		).toBeTruthy();
	});

	it("keeps the box switch and never shows another box's numbers while a box loads", async () => {
		api.activity.diskUse.query.mockImplementation((input: { box: string }) =>
			input.box === "local"
				? Promise.resolve(view({ boxes: TWO_BOXES }))
				: new Promise(() => {}),
		);
		computers(TWO_BOXES);
		const user = userEvent.setup();
		const { frame } = await open();
		await table(frame);
		const chip = await within(frame).findByRole("button", { name: "box-2" });
		await user.click(chip);
		await waitFor(() => expect(chip.getAttribute("aria-pressed")).toBe("true"));
		expect(chip.isConnected).toBe(true);
		expect(document.activeElement).toBe(chip);
		expect(within(frame).queryByRole("table")).toBeNull();
		expect(within(frame).queryByText("build-vm")).toBeNull();
	});

	it("drops the numbers and the chip of a box that was removed meanwhile", async () => {
		computers(TWO_BOXES);
		answer({ boxes: TWO_BOXES });
		const { frame, queryClient } = await open(`/activity/use/${BOX}`);
		await table(frame);
		api.activity.diskUse.query.mockRejectedValue(
			trpcError("That box is not there any more", "NOT_FOUND"),
		);
		computers([{ box: "local", name: "neo-host", color: "#4f95ff" }]);
		await queryClient.refetchQueries({ queryKey: ["activity", "disk-use"] });
		expect(
			await within(frame).findByText("That box is not there any more"),
		).toBeTruthy();
		expect(within(frame).queryByRole("table")).toBeNull();
		await waitFor(() =>
			expect(within(frame).queryByRole("group", { name: "Box" })).toBeNull(),
		);
		expect(
			within(frame).getByRole("link", { name: "This server" }),
		).toBeTruthy();
	});

	it("keeps the numbers and says so when they cannot be read again", async () => {
		const { frame, queryClient } = await open();
		await table(frame);
		api.activity.diskUse.query.mockRejectedValue(
			trpcError("The database is busy", "UNAVAILABLE"),
		);
		await queryClient.refetchQueries({ queryKey: ["activity", "disk-use"] });
		expect(
			await within(frame).findByText("Could not read the disk use again"),
		).toBeTruthy();
		expect(frame.textContent).toContain(
			"These are the numbers from before. The database is busy",
		);
		expect(within(frame).getByRole("table")).toBeTruthy();
	});

	it("opens a box and a range from its address", async () => {
		computers(TWO_BOXES);
		answer({ boxes: TWO_BOXES });
		const { frame } = await open(`/activity/use/${BOX}?range=30`);
		await table(frame);
		expect(api.activity.diskUse.query).toHaveBeenCalledWith({
			box: BOX,
			range: "30",
		});
		expect(
			within(frame)
				.getByRole("button", { name: "30 days" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("says since when it counts while there is less than a day of numbers", async () => {
		answer({ since: NOW - 3 * HOUR, firstDayOnly: true });
		const { frame } = await open("/activity/use?range=7");
		await table(frame);
		expect(
			within(frame).getByText("neod has counted for 3 hours"),
		).toBeTruthy();
		expect(frame.textContent).toContain(
			"There is nothing older yet, so all three ranges show the same.",
		);
		// not "in the last 7 days": there are three hours of them
		await waitFor(() =>
			expect(frame.querySelector(".use-say p")?.textContent).toContain(
				`since ${formatTime(NOW - 3 * HOUR, "UTC")}`,
			),
		);
	});

	it("shows no such note once there is more than a day", async () => {
		const { frame } = await open();
		await table(frame);
		expect(within(frame).queryByText(/neod has counted for/)).toBeNull();
	});

	it.each([
		["offline", "box-2 is offline"],
		["updating", "box-2 is being updated"],
		["old", "box-2 is on another release"],
	] as const)(
		"says when a box that is %s was last read",
		async (why, title) => {
			answer({
				boxes: TWO_BOXES,
				away: { why, lastAt: NOW - 16 * HOUR - 40 * 60_000 },
			});
			const { frame } = await open(`/activity/use/${BOX}?range=7`);
			await table(frame);
			expect(within(frame).getByText(title)).toBeTruthy();
			await waitFor(() =>
				expect(frame.textContent).toContain(
					`numbers up to yesterday at ${formatTime(NOW - 16 * HOUR - 40 * 60_000, "UTC")}.`,
				),
			);
		},
	);

	it("says so when nothing is counted yet", async () => {
		answer({ rows: [], since: null, firstDayOnly: true, drives: [] });
		const { frame } = await open();
		expect(
			await within(frame).findByText("Nothing is counted yet"),
		).toBeTruthy();
		expect(within(frame).queryByRole("table")).toBeNull();
		expect(within(frame).queryByText(/wrote/)).toBeNull();
	});

	it.each([
		[
			"just installed",
			{ since: NOW - 60_000, firstDayOnly: true },
			`No numbers since ${formatTime(NOW - 60_000, "UTC")}`,
			"neod adds to them about once a minute.",
		],
		[
			"away since yesterday",
			{ away: { why: "offline", lastAt: NOW - DAY } },
			"No numbers today",
			"They are added when neo-host answers again.",
		],
	] as const)(
		"has no numbers to show: %s",
		async (_name, over, title, text) => {
			answer({ rows: [], ...over });
			const { frame } = await open();
			expect(await within(frame).findByText(title)).toBeTruthy();
			expect(within(frame).getByText(text)).toBeTruthy();
		},
	);

	it("shows the drives of the box as links, with the time they have left", async () => {
		const { frame } = await open();
		await table(frame);
		const link = within(frame).getByRole("link", { name: /NVMe SSD 1 TB/ });
		expect(link.getAttribute("href")).toBe(
			"/disk/drives/local/0123456789abcdef",
		);
		expect(link.textContent).toContain("about 3 months left");
	});

	it("shows names as they are, as text", async () => {
		const odd = `<img src=x onerror=alert(1)> ${"very-long-".repeat(18)}`;
		answer({
			rows: [row("stack", odd, 3, 0, [["<b>bold</b>", 3, 0]])],
		});
		const user = userEvent.setup();
		const { frame } = await open();
		const all = await table(frame);
		expect(names(all)).toEqual([odd]);
		await user.click(within(all).getByRole("button", { name: /^<img/ }));
		expect(within(all).getByText("<b>bold</b>")).toBeTruthy();
		expect(frame.querySelector("img[src=x]")).toBeNull();
	});

	it("says so when the box is not there any more", async () => {
		api.activity.diskUse.query.mockRejectedValue(
			trpcError("That box is not there any more", "NOT_FOUND"),
		);
		const { frame } = await open(`/activity/use/box-0000dead`);
		expect(
			await within(frame).findByText("That box is not there any more"),
		).toBeTruthy();
		expect(
			within(frame).getByRole("link", { name: "This server" }),
		).toBeTruthy();
	});

	it("is a list on the phone, with the order in a menu", async () => {
		const user = userEvent.setup();
		const { frame } = await open("/activity/use", "phone");
		const all = await list(frame);
		expect(within(frame).queryByRole("table")).toBeNull();
		expect(names(all)[0]).toBe("build-vm");
		// no column head says what the share is of
		expect(
			within(all).getByRole("button", { name: /40 % of all writes$/ }),
		).toBeTruthy();
		await user.selectOptions(
			within(frame).getByRole("combobox", { name: "Order by" }),
			"read",
		);
		expect(names(all)[0]).toBe("photos");
		await user.click(opener(all, "photos"));
		expect(within(all).getByText("photos-db-1")).toBeTruthy();
		expect(within(all).getByText("All together")).toBeTruthy();
	});
});

describe("the words of a range", () => {
	it("steps back by days of the calendar, across a change of the clock", () => {
		// 29 March 2027, 00:30 in Berlin: the clock went forward the night before
		const at = Date.UTC(2027, 2, 28, 22, 30);
		// the day before the seven days of this range
		const since = Date.UTC(2027, 2, 22, 9);
		expect(rangeWords({ at, range: "7", since }, "Europe/Berlin")).toBe(
			"in the last 7 days",
		);
		// their first day
		expect(
			rangeWords({ at, range: "7", since: since + DAY }, "Europe/Berlin"),
		).toBe(`since ${formatDate(since + DAY, "Europe/Berlin")}`);
	});
});

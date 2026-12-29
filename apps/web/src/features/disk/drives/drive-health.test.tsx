import {
	type DriveHealthList,
	type DriveHealthView,
	estimateLife,
	type ListedDrive,
	NeoError,
} from "@neo/shared";
import {
	act,
	fireEvent,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { formatDate, formatShortDate, formatTime } from "@/lib/format";
import { createJobWatch } from "@/test/job-watch";
import { renderNative } from "@/test/render-native";
import { driveFacts } from "./health-format";

// Disk > Drives with the drive health, in every situation of the approved page: healthy, worn, failing, not in use, no wear
// figure, two days counted, a second box that is away, and one without the tool.

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	host: { info: { query: vi.fn() } },
	machines: { storage: { get: { query: vi.fn() }, set: { mutate: vi.fn() } } },
	storage: { mounts: { list: { query: vi.fn() } } },
	disk: {
		filesystems: { query: vi.fn() },
		drives: { query: vi.fn() },
		latest: { query: vi.fn() },
		history: { query: vi.fn() },
		scan: {
			start: { mutate: vi.fn() },
			stop: { mutate: vi.fn() },
			status: { query: vi.fn() },
		},
		health: {
			list: { query: vi.fn() },
			values: { query: vi.fn() },
			check: { mutate: vi.fn() },
			setRating: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const FEATURES = [
	"home",
	"settings",
	"settings.storage",
	"machines",
	"docker",
	"terminal",
] as const;
const GB = 1e9;
const BOX = "box-00000b02";

/** `n` days before today (negative: after), as the server writes a day. */
function dayKey(back: number): string {
	const d = new Date();
	d.setDate(d.getDate() - back);
	const two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
function at(back: number, hour: number, minute: number): number {
	const d = new Date();
	d.setDate(d.getDate() - back);
	d.setHours(hour, minute, 0, 0);
	return d.getTime();
}

/** A time of day as the page words it: the browser's locale writes it. */
const clock = (hour: number, minute: number) => formatTime(at(0, hour, minute));
/** A date as the page words it: with the year when it is another one. */
const dated = (moment: number) =>
	new Date(moment).getFullYear() === new Date().getFullYear()
		? formatShortDate(moment)
		: formatDate(moment);

/** The key the health of a drive of this box is under, as `view` makes it for the drive of that name. */
const keyOf = (path: string) => "a".repeat(15) + path.slice(-1);

const drive = (
	over: Partial<ListedDrive> & Pick<ListedDrive, "path">,
): ListedDrive => ({
	id: `id-SERIALLOCAL-${over.path}`,
	key: keyOf(over.path),
	model: "Example Model X",
	vendor: null,
	serial: "SERIALLOCAL",
	bus: "nvme",
	sizeBytes: 1000 * GB,
	removable: false,
	readOnly: false,
	table: "gpt",
	partitions: [
		{
			path: `${over.path}p1`,
			number: 1,
			start: 1_048_576,
			sizeBytes: 900 * GB,
			fsType: "ext4",
			label: null,
			uuid: null,
			mountpoints: ["/"],
			usedBytes: 412 * GB,
			use: ["system", "mounted"],
		},
	],
	use: ["system"],
	changeable: false,
	lockedReason: "Holds the system",
	...over,
});

interface Make {
	box?: string;
	device?: string;
	wear?: number | null;
	total?: number | null;
	perDay?: number;
	counted?: number;
	temperature?: number | null;
	health?: DriveHealthView["health"];
	text?: string;
	over?: Partial<DriveHealthView>;
}

function view({
	box = "local",
	device = "nvme0n1",
	wear = 4,
	total = 14_200 * GB,
	perDay = 40 * GB,
	counted = 30,
	temperature = 38,
	health = "healthy",
	text = "No problems found.",
	over = {},
}: Make = {}): DriveHealthView {
	const estimate = estimateLife({
		failing: health === "failing",
		hasHealth: health !== "nodata",
		rotational: false,
		fullDays: counted,
		bytesPerDay: counted > 0 ? perDay : null,
		wearPercent: wear,
		totalBytes: total,
		ratingTb: over.ratingTb ?? null,
	});
	return {
		box: box as DriveHealthView["box"],
		key: (box === "local" ? "a" : "b").repeat(15) + device.slice(-1),
		device,
		title: "NVMe SSD 1 TB",
		bus: "nvme",
		sizeBytes: 1000 * GB,
		removable: false,
		unused: false,
		lockedReason: "Holds the system",
		parts: [
			{
				name: `${device}p1`,
				fsType: "ext4",
				sizeBytes: 900 * GB,
				usedBytes: 188 * GB,
			},
		],
		health,
		text,
		shortLife: estimate.days !== null && estimate.days < 365,
		state: health === "nodata" ? "unsupported" : "ok",
		reason: health === "nodata" ? "usb-adapter" : null,
		checkedAt: at(0, 14, 5),
		readAt: health === "nodata" ? null : at(0, 14, 5),
		facts:
			health === "nodata"
				? null
				: {
						at: at(0, 14, 5),
						state: "ok",
						reason: null,
						rotational: false,
						passed: health !== "failing",
						wearPercent: wear,
						written: total === null ? null : { bytes: total, raw: null },
						temperatureC: temperature,
						powerOnHours: 8766,
						powerCycles: 41,
						reallocated: null,
						pending: null,
						uncorrectable: null,
						reportedUncorrectable: null,
						crcErrors: null,
						mediaErrors: health === "failing" ? 152 : 0,
						criticalWarning: 0,
						sparePercent: 100,
						spareLimit: 10,
						failedNow: false,
						selfTest: { passed: true, atHours: 8766 - 96 },
					},
		totalBytes: total,
		ownBytes: perDay * counted,
		countedSince: at(30, 0, 0),
		days: Array.from({ length: 30 }, (_, i) => {
			const back = 29 - i;
			return {
				day: dayKey(back),
				writtenBytes: back === 0 ? 38 * GB : back <= counted ? perDay : null,
			};
		}),
		bytesPerDay: counted > 0 ? perDay : null,
		fullDays: counted,
		ratingTb: null,
		estimate,
		...over,
	};
}

const boxes = (
	two = true,
	second: Partial<DriveHealthList["boxes"][number]> = {},
): DriveHealthList["boxes"] => [
	{
		box: "local",
		name: "neo-host",
		color: "blue",
		away: null,
		noTool: false,
	},
	...(two
		? [
				{
					box: BOX as never,
					name: "box-2",
					color: "violet" as const,
					away: null,
					noTool: false,
					...second,
				},
			]
		: []),
];

function answer(
	drives: DriveHealthView[],
	list: DriveHealthList["boxes"] = boxes(),
	local: ListedDrive[] = [drive({ path: "/dev/nvme0n1" })],
) {
	api.disk.drives.query.mockResolvedValue({ drives: local, at: 1 });
	api.disk.health.list.query.mockResolvedValue({
		boxes: list,
		drives,
		at: Date.now(),
	} satisfies DriveHealthList);
}

const watch = createJobWatch();

beforeEach(() => {
	vi.resetAllMocks();
	watch.reset();
	api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	localStorage.clear();
	api.host.info.query.mockResolvedValue({ hostname: "neo-host", os: "debian" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.disk.filesystems.query.mockResolvedValue([]);
	api.disk.scan.status.query.mockResolvedValue({ running: null, roots: [] });
	api.disk.health.values.query.mockResolvedValue({
		at: 1,
		values: [{ name: "percentage_used", value: "4" }],
	});
	answer([view(), view({ box: BOX })]);
});

async function open(
	href = "/disk/drives",
	device: "desktop" | "phone" = "desktop",
) {
	const rendered = renderNative(href, { device, features: FEATURES });
	const frame =
		device === "desktop"
			? await screen.findByRole("region", { name: /^Disk/ })
			: await screen.findByTestId("phone-shell");
	return { ...rendered, frame };
}
const cardOf = async (scope: HTMLElement, section: string) => {
	const region = await within(scope).findByRole("region", { name: section });
	await within(region).findAllByText("Wear");
	return region;
};

describe("Disk > Drives, health", () => {
	it("groups the drives by computer, with the health of each", async () => {
		const { frame } = await open();
		const here = await cardOf(frame, "Drives on neo-host");
		expect(within(here).getByRole("heading").textContent).toBe(
			"neo-host1This box",
		);
		expect(within(here).getByText("NVMe SSD 1 TB")).toBeTruthy();
		expect(
			within(here).getByText("nvme0n1 · NVMe · 1 TB · Example Model X"),
		).toBeTruthy();
		expect(within(here).getByText("Healthy")).toBeTruthy();
		expect(
			within(here).getByRole("progressbar", { name: "Wear" }),
		).toBeTruthy();
		expect(within(here).getByText("14.2 TB")).toBeTruthy();
		expect(within(here).getByText("the drive's own count")).toBeTruthy();
		expect(within(here).getByText("about 40 GB")).toBeTruthy();
		expect(within(here).getByText("average of 30 days")).toBeTruthy();
		expect(within(here).getByText("over 10 years")).toBeTruthy();
		expect(within(here).getByText("38 °C")).toBeTruthy();
		expect(
			within(here).getByText(
				/^Based on the drive's own wear figure \(4 % used/,
			),
		).toBeTruthy();
		expect(
			within(here).getByRole("img", {
				name: /^Written per day over the last 30 days/,
			}),
		).toBeTruthy();
		expect(
			within(here).getByRole("button", { name: "Health details" }),
		).toBeTruthy();
		// this box keeps its partition table
		expect(within(here).getByRole("table")).toBeTruthy();

		const second = await cardOf(frame, "Drives on box-2");
		expect(
			within(second).getByText(
				"Holds the system. Changes are made on box-2 itself.",
			),
		).toBeTruthy();
		expect(within(second).queryByRole("table")).toBeNull();
		expect(
			within(second).queryByRole("button", { name: /Format|Partition|Eject/ }),
		).toBeNull();
		expect(second.textContent).not.toContain("SERIAL");
	});

	it("with one computer there is no heading and no colour dot", async () => {
		answer([view()], boxes(false));
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		expect(within(here).queryByRole("heading")).toBeNull();
		expect(here.querySelector(".bx-dot")).toBeNull();
	});

	it("worn: a warning on the card and how long it lasts", async () => {
		const text =
			"At this rate this drive lasts less than a year. Keep your backups current and plan a new drive.";
		answer([
			view({
				wear: 71,
				total: 41_300 * GB,
				perDay: 200 * GB,
				health: "warning",
				text,
			}),
		]);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives on neo-host");
		expect(within(here).getByText("Warning")).toBeTruthy();
		expect(within(here).getByRole("status").textContent).toContain(text);
		expect(within(here).getByText("about 3 months")).toBeTruthy();
		expect(within(here).getByText("at this rate")).toBeTruthy();
	});

	it("failing: an alert with the reason and the way to Backups, no time left", async () => {
		answer([
			view({
				health: "failing",
				text: "This drive is failing: 152 reads or writes went wrong. Copy what you need off it now and replace it.",
			}),
		]);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives on neo-host");
		const alert = within(here).getByRole("alert");
		expect(within(alert).getByText("This drive is failing")).toBeTruthy();
		expect(
			within(alert).getByText(
				"152 reads or writes went wrong. Copy what you need off it now and replace it.",
			),
		).toBeTruthy();
		expect(
			within(alert)
				.getByRole("link", { name: "Back it up now" })
				.getAttribute("href"),
		).toBe("/backups");
		expect(within(here).getByText("No estimate")).toBeTruthy();
		expect(here.querySelector(".card-bad")).not.toBeNull();
	});

	it("not in use: the badge, nothing written and why there is no estimate", async () => {
		answer([view({ perDay: 0, over: { unused: true } })], boxes(false), [
			drive({
				path: "/dev/nvme0n1",
				use: [],
				changeable: true,
				lockedReason: null,
			}),
		]);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		expect(within(here).getByText("Not in use")).toBeTruthy();
		expect(within(here).getByText("Nothing")).toBeTruthy();
		expect(
			within(here).getByText(
				"Almost nothing was written to this drive in the last 30 days.",
			),
		).toBeTruthy();
	});

	it("no wear figure, and a USB drive that says nothing: no made-up numbers", async () => {
		answer(
			[
				view({ device: "sda", wear: null, total: 6200 * GB }),
				view({
					device: "sdb",
					wear: null,
					total: null,
					temperature: null,
					perDay: 1.6 * GB,
					health: "nodata",
					text: "The USB adapter does not pass on health data.",
				}),
			],
			boxes(false),
			[
				drive({ path: "/dev/sda", bus: "sata" }),
				drive({ path: "/dev/sdb", bus: "usb", removable: true }),
			],
		);
		const { frame } = await open();
		const region = await cardOf(frame, "Drives");
		const [data, usb] = within(region).getAllByRole("listitem") as [
			HTMLElement,
			HTMLElement,
		];
		expect(within(data).getByText("Not reported")).toBeTruthy();
		expect(
			within(data).queryByRole("progressbar", { name: "Wear" }),
		).toBeNull();
		expect(
			within(data).getByRole("button", {
				name: "Type in the maker's rating…",
			}),
		).toBeTruthy();
		expect(within(usb).getByText("Removable")).toBeTruthy();
		expect(within(usb).getByText("No health data")).toBeTruthy();
		expect(
			within(usb).getByText(
				"The USB adapter does not pass on health data. neod still counts what is written to it.",
			),
		).toBeTruthy();
		expect(
			within(usb).getByText(`Written since ${dated(at(30, 0, 0))}`),
		).toBeTruthy();
		expect(within(usb).getByText("about 48 GB")).toBeTruthy();
		expect(within(usb).getByText("neod's own count")).toBeTruthy();
		expect(within(usb).getAllByText("Not reported")).toHaveLength(2);
		expect(
			within(usb).queryByRole("button", { name: /maker's rating/ }),
		).toBeNull();
	});

	it("two days counted: not yet", async () => {
		answer([view({ counted: 2 })], boxes(false));
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		expect(within(here).getByText("Not yet")).toBeTruthy();
		expect(within(here).getByText("average of 2 days")).toBeTruthy();
		expect(
			within(here).getByText(
				"neod has counted for 2 days. It says how long a drive lasts after 7 days.",
			),
		).toBeTruthy();
	});

	it("keeps the health with its drive when two drives swap names", async () => {
		// the health was stored while A was sda and B was sdb; now they are the other way round
		answer(
			[
				view({
					device: "sda",
					wear: 38,
					health: "failing",
					text: "This drive is failing: the drive itself says so.",
				}),
				view({ device: "sdb" }),
			],
			boxes(false),
			[
				drive({ path: "/dev/sda", model: "Model B", key: keyOf("/dev/sdb") }),
				drive({ path: "/dev/sdb", model: "Model A", key: keyOf("/dev/sda") }),
			],
		);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		const [first, second] = within(here).getAllByRole("listitem");
		expect(first?.textContent).toContain("Model B");
		expect(first?.textContent).toContain("Healthy");
		expect(second?.textContent).toContain("Model A");
		expect(second?.textContent).toContain("This drive is failing");
		// its sheet names the device the drive has now
		await userEvent.click(
			within(second as HTMLElement).getByRole("button", {
				name: "Health details",
			}),
		);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		expect(sheet.textContent).toContain("sdb · NVMe · neo-host");
	});

	it("a drive the health does not know has none, whatever its name", async () => {
		answer([view({ device: "sda" })], boxes(false), [
			drive({ path: "/dev/sda", key: "c".repeat(16) }),
		]);
		const { frame } = await open();
		const here = await within(frame).findByRole("region", { name: "Drives" });
		await within(here).findByText(/sda ·/);
		await waitFor(() => expect(api.disk.health.list.query).toHaveBeenCalled());
		await act(async () => {});
		expect(within(here).queryByText("Healthy")).toBeNull();
		expect(within(here).queryByText("Wear")).toBeNull();
	});

	it("shows no old temperature as current when the last reading failed", async () => {
		answer(
			[view({ over: { state: "failed", readAt: at(1, 21, 40) } })],
			boxes(false),
		);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		expect(within(here).queryByText("38 °C")).toBeNull();
		expect(within(here).getByText("Unknown")).toBeTruthy();
		expect(
			within(here).getByText(`last read yesterday at ${clock(21, 40)}`),
		).toBeTruthy();
	});

	it("shows no stored temperature as current before the drive was asked again", async () => {
		answer(
			[view({ over: { state: null, readAt: at(1, 21, 40) } })],
			boxes(false),
		);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		expect(within(here).queryByText("38 °C")).toBeNull();
		expect(
			within(here).getByText(`last read yesterday at ${clock(21, 40)}`),
		).toBeTruthy();
	});

	it("takes absurd hours of a drive without breaking, and the larger count of failed reads", () => {
		const base = view();
		const facts = base.facts as NonNullable<typeof base.facts>;
		const odd = {
			...base,
			facts: {
				...facts,
				mediaErrors: null,
				uncorrectable: 0,
				reportedUncorrectable: 150,
				powerOnHours: Number.MAX_SAFE_INTEGER,
				selfTest: { passed: true, atHours: 0 },
			},
		};
		expect(driveFacts(odd, "UTC")).toEqual(
			expect.arrayContaining([
				{ k: "Failed reads and writes", value: "150" },
				{ k: "Last self-test", value: "Passed" },
			]),
		);
	});

	it("a box that is away keeps its values, marked as old", async () => {
		const read = at(1, 21, 40);
		answer(
			[view(), view({ box: BOX, over: { readAt: read } })],
			boxes(true, { away: { why: "offline", lastAt: read } }),
		);
		const { frame } = await open();
		const second = await cardOf(frame, "Drives on box-2");
		expect(within(second).getByText("box-2 is offline")).toBeTruthy();
		expect(
			within(second).getByText(
				`These are its values from yesterday at ${clock(21, 40)}. They update when it answers again.`,
			),
		).toBeTruthy();
		expect(within(second).getByText("Healthy when last read")).toBeTruthy();
		expect(within(second).getByText("Unknown")).toBeTruthy();
		expect(within(second).getByText("the box is off")).toBeTruthy();
	});

	it("a sleeping drive says so; a box being updated says that", async () => {
		const asleep = "The drive is asleep. neod does not wake it.";
		answer(
			[
				view({
					health: "asleep",
					text: asleep,
					over: { state: "asleep", readAt: at(1, 14, 5) },
				}),
				view({ box: BOX }),
			],
			boxes(true, { away: { why: "updating", lastAt: null } }),
		);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives on neo-host");
		expect(within(here).getByText("Asleep")).toBeTruthy();
		expect(
			within(here).getByText(
				`Asleep, last read yesterday at ${clock(14, 5)}. neod does not wake it.`,
			),
		).toBeTruthy();
		// what was measured then is not the temperature of now
		expect(within(here).queryByText("38 °C")).toBeNull();
		expect(within(here).getByText("Unknown")).toBeTruthy();
		expect(
			within(here).getByText(`last read yesterday at ${clock(14, 5)}`),
		).toBeTruthy();
		const second = await cardOf(frame, "Drives on box-2");
		expect(within(second).getByText("box-2 is being updated")).toBeTruthy();
		expect(
			within(second).getByText("neod has not heard from it yet."),
		).toBeTruthy();
		expect(within(second).getByText("the box is being updated")).toBeTruthy();
	});

	it("a box whose update failed is not said to be updated", async () => {
		answer(
			[view({ box: BOX })],
			boxes(true, { away: { why: "old", lastAt: null } }),
		);
		const { frame } = await open();
		const second = await cardOf(frame, "Drives on box-2");
		expect(
			within(second).getByText("box-2 is on another release"),
		).toBeTruthy();
		expect(
			within(second).getByText("the box is on another release"),
		).toBeTruthy();
	});

	it("a box without the tool says how to get it, and counts on", async () => {
		answer(
			[
				view(),
				view({
					box: BOX,
					wear: null,
					total: null,
					temperature: null,
					health: "nodata",
					text: "The tool that reads drive health is not installed on box-2.",
					over: { state: "no-tool", reason: null },
				}),
			],
			boxes(true, { noTool: true }),
		);
		const { frame } = await open();
		const second = await within(frame).findByRole("region", {
			name: "Drives on box-2",
		});
		expect(
			await within(second).findByText("box-2 cannot read drive health"),
		).toBeTruthy();
		expect(
			within(second).getByText(
				"The tool for it (smartmontools) is not installed there. Run the neod installer on box-2 again. neod still counts what is written.",
			),
		).toBeTruthy();
		expect(second.querySelector(".drv-note")).toBeNull();
	});

	it("the drives are there without the health, and the second box without this box's list", async () => {
		api.disk.health.list.query.mockRejectedValue(new Error("no health"));
		const first = await open();
		expect(
			await within(first.frame).findByText("Could not read the drive health"),
		).toBeTruthy();
		expect(
			await within(first.frame).findByText("Example Model X", {
				selector: ".card-title",
			}),
		).toBeTruthy();
		first.unmount();

		answer([view({ box: BOX })]);
		api.disk.drives.query.mockRejectedValue(new Error("lsblk failed"));
		const { frame } = await open();
		expect(
			await within(frame).findByText("Could not read the drives"),
		).toBeTruthy();
		await cardOf(frame, "Drives on box-2");
	});
});

describe("a drive's sheet", () => {
	const key = () => view().key;

	it("opens from the card and gives focus back when it closes", async () => {
		const user = userEvent.setup();
		const { frame } = await open();
		const here = await cardOf(frame, "Drives on neo-host");
		const button = within(here).getByRole("button", { name: "Health details" });
		await user.click(button);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		expect(within(sheet).getByText("nvme0n1 · NVMe · neo-host")).toBeTruthy();
		await user.click(within(sheet).getByRole("button", { name: "Close" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() => expect(document.activeElement).toBe(button));
	});

	it("opens at its address: state, chart, what the drive says and when", async () => {
		const user = userEvent.setup();
		await open(`/disk/drives/local/${key()}`);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		expect(within(sheet).getByText("No problems found.")).toBeTruthy();
		expect(within(sheet).getByText("Powered on")).toBeTruthy();
		expect(within(sheet).getByText("1 year 0 months")).toBeTruthy();
		expect(within(sheet).getByText("Power cycles")).toBeTruthy();
		expect(within(sheet).getByText("Failed reads and writes")).toBeTruthy();
		expect(within(sheet).getByText("Spare space left")).toBeTruthy();
		// the test ran 96 hours of power-on before the reading of today 14:05
		expect(
			within(sheet).getByText(
				`Passed, about ${dated(at(0, 14, 5) - 96 * 3_600_000)}`,
			),
		).toBeTruthy();
		expect(
			within(sheet).getByText(`Read today at ${clock(14, 5)}`),
		).toBeTruthy();
		expect(
			within(sheet).getByText("The lighter last bar is today so far."),
		).toBeTruthy();
		// the raw table is asked for only when it is opened
		expect(api.disk.health.values.query).not.toHaveBeenCalled();
		await user.click(within(sheet).getByText("All values from the drive"));
		expect(await within(sheet).findByText("percentage_used")).toBeTruthy();
		expect(api.disk.health.values.query).toHaveBeenCalledWith({
			box: "local",
			key: key(),
		});
	});

	it("reads the chart with the arrow keys and shows it as a table", async () => {
		const user = userEvent.setup();
		await open(`/disk/drives/local/${key()}`);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		const bars = within(sheet).getByRole("group", {
			name: /^Bar chart of written per day/,
		});
		act(() => bars.focus());
		expect(within(bars).getByText("Today so far: 38 GB")).toBeTruthy();
		await user.keyboard("{ArrowLeft}");
		expect(within(bars).getByText("Yesterday: 40 GB")).toBeTruthy();
		await user.keyboard("{Home}");
		// the first of the thirty days, the day as the server wrote it
		expect(
			within(bars).getByText(
				`${formatShortDate(Date.parse(dayKey(29)), "UTC")}: 40 GB`,
			),
		).toBeTruthy();
		await user.click(
			within(sheet).getByRole("button", { name: "Show as table" }),
		);
		const table = within(sheet).getByRole("table", {
			name: "Written per day",
		});
		expect(within(table).getAllByRole("row")).toHaveLength(31);
		expect(within(table).getByText("Today so far")).toBeTruthy();
		expect(
			within(sheet).getByRole("button", { name: "Show as chart" }),
		).toBeTruthy();
	});

	it("failing: says to copy the files off and links to Backups", async () => {
		answer([
			view({ health: "failing", text: "This drive is failing: x. Replace." }),
		]);
		await open(`/disk/drives/local/${key()}`);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		const alert = within(sheet).getByRole("alert");
		expect(
			within(alert).getByText("Copy your files off this drive now"),
		).toBeTruthy();
		expect(
			within(alert).getByRole("link", { name: "Back it up now" }),
		).toBeTruthy();
	});

	it("checks the drive now, and says why it cannot", async () => {
		const user = userEvent.setup();
		api.disk.health.check.mutate.mockResolvedValueOnce(
			view({ over: { title: "NVMe SSD 1 TB", bytesPerDay: 41 * GB } }),
		);
		api.disk.health.check.mutate.mockRejectedValueOnce(
			new NeoError(
				"CONFLICT",
				"This drive was just checked. Try again in a minute",
			),
		);
		await open(`/disk/drives/local/${key()}`);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		const check = within(sheet).getByRole("button", { name: "Check now" });
		await user.click(check);
		expect(api.disk.health.check.mutate).toHaveBeenCalledWith({
			box: "local",
			key: key(),
		});
		await waitFor(() => expect(check.getAttribute("aria-busy")).toBeNull());
		await user.click(check);
		expect(
			await screen.findByText(
				"This drive was just checked. Try again in a minute",
			),
		).toBeTruthy();
	});

	it("a box that is away: last read, and no check", async () => {
		const read = at(1, 21, 40);
		answer(
			[view(), view({ box: BOX, over: { readAt: read } })],
			boxes(true, { away: { why: "offline", lastAt: read } }),
		);
		await open(`/disk/drives/${BOX}/${view({ box: BOX }).key}`);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		expect(
			within(sheet).getByText(`Last read yesterday at ${clock(21, 40)}`),
		).toBeTruthy();
		expect(
			within(sheet).getByText("These values are not current."),
		).toBeTruthy();
		const check = within(sheet).getByRole("button", { name: "Check now" });
		expect((check as HTMLButtonElement).disabled).toBe(true);
		expect(check.getAttribute("title")).toBe("box-2 is offline.");
	});

	it("an address of a drive that is gone says so", async () => {
		const { frame } = await open("/disk/drives/local/0000000000000000");
		expect(
			await within(frame).findByText("That drive is not there any more."),
		).toBeTruthy();
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("is a bottom sheet on the phone, without accessibility violations", async () => {
		const { baseElement } = await open(`/disk/drives/local/${key()}`, "phone");
		await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		expect((await axe(baseElement)).violations).toEqual([]);
	});
});

describe("the maker's rating", () => {
	const noWear = () => view({ wear: null, total: 6200 * GB });

	it("refuses less than what is written, then saves", async () => {
		const user = userEvent.setup();
		answer([noWear()], boxes(false));
		api.disk.health.setRating.mutate.mockResolvedValue(
			view({ wear: null, total: 6200 * GB, over: { ratingTb: 300 } }),
		);
		const { frame } = await open();
		const here = await cardOf(frame, "Drives");
		await user.click(
			within(here).getByRole("button", { name: "Type in the maker's rating…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Maker's rating",
		});
		const input = within(dialog).getByRole("textbox", {
			name: "How much the maker says may be written, in TB",
		});
		await user.type(input, "6");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		expect(within(dialog).getByRole("alert").textContent).toBe(
			"Type a number larger than what is already written (6.2 TB).",
		);
		expect(api.disk.health.setRating.mutate).not.toHaveBeenCalled();
		await user.clear(input);
		await user.type(input, "300");
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(api.disk.health.setRating.mutate).toHaveBeenCalledWith({
			box: "local",
			key: noWear().key,
			ratingTb: 300,
		});
		expect(
			await within(here).findByText(/maker's rating you typed in \(300 TB\)/),
		).toBeTruthy();
	});

	it("from the sheet it closes back to the sheet", async () => {
		const user = userEvent.setup();
		answer([noWear()], boxes(false));
		await open(`/disk/drives/local/${noWear().key}`);
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		const ask = within(sheet).getByRole("button", {
			name: "Type in the maker's rating…",
		});
		await user.click(ask);
		const dialog = await screen.findByRole("dialog", {
			name: "Maker's rating",
		});
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		await waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "Maker's rating" }),
			).toBeNull(),
		);
		expect(screen.getByRole("dialog", { name: "NVMe SSD 1 TB" })).toBeTruthy();
		await waitFor(() => expect(document.activeElement).toBe(ask));
	});
});

describe("a drive's sheet, to the rating and to who writes", () => {
	const rated = () =>
		view({ wear: null, total: 6200 * GB, over: { ratingTb: 300 } });
	const openSheet = async (of: DriveHealthView, features = FEATURES) => {
		renderNative(`/disk/drives/local/${of.key}`, {
			device: "desktop",
			features: features as never,
		});
		return screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
	};

	it("offers to change a rating that is in use, with the value filled in; emptied it goes", async () => {
		const user = userEvent.setup();
		answer([rated()], boxes(false));
		api.disk.health.setRating.mutate.mockResolvedValue(rated());
		const sheet = await openSheet(rated());
		await user.click(
			within(sheet).getByRole("button", { name: "Change the maker's rating" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Maker's rating",
		});
		const input = within(dialog).getByRole("textbox");
		expect(input).toHaveProperty("value", "300");
		await user.clear(input);
		await user.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.disk.health.setRating.mutate).toHaveBeenCalledWith({
				box: "local",
				key: rated().key,
				ratingTb: null,
			}),
		);
	});

	it("has no Change where no typed rating is in use", async () => {
		// the estimate comes from the drive's wear figure, a rating or not
		const worn = view({ over: { ratingTb: 300 } });
		answer([worn], boxes(false));
		const sheet = await openSheet(worn);
		expect(within(sheet).queryByRole("button", { name: /rating/ })).toBeNull();
	});

	// a passed rating warns: a typo in it must be correctable, in every state in which neod holds on to it
	it.each([
		["passed", "past", { total: 70_000 * GB }],
		["typed, with too few days counted", "not-yet", { counted: 3 }],
		["typed for a drive that is hardly written", "idle", { perDay: 1000 }],
	] as const)("has a Change for a rating that is %s", async (_is, kind, of) => {
		const user = userEvent.setup();
		const typed = view({
			wear: null,
			total: 6200 * GB,
			...of,
			over: { ratingTb: 60 },
		});
		expect(typed.estimate.kind).toBe(kind);
		answer([typed], boxes(false));
		const sheet = await openSheet(typed);
		await user.click(
			within(sheet).getByRole("button", { name: "Change the maker's rating" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Maker's rating",
		});
		expect(within(dialog).getByRole("textbox")).toHaveProperty("value", "60");
	});

	it("leads to who writes on that box over 30 days, where Activity is on", async () => {
		const there = view({ box: BOX });
		answer([there]);
		renderNative(`/disk/drives/${BOX}/${there.key}`, {
			device: "desktop",
			features: [...FEATURES, "activity"],
		});
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		const link = within(sheet).getByRole("link", {
			name: /See which apps write/,
		});
		expect(link.getAttribute("href")).toBe(`/activity/use/${BOX}?range=30`);
		// the list it opens is of the whole computer, whichever drive the sheet is of
		expect(link.textContent).toContain("all drives of box-2");
	});

	it("has no such way where Activity is off", async () => {
		answer([view()], boxes(false));
		const sheet = await openSheet(view());
		expect(
			within(sheet).queryByRole("link", { name: /See which apps write/ }),
		).toBeNull();
	});
});

describe("leaving a drive's sheet on the phone", () => {
	it.each([
		["See which apps write", view()],
		[
			"Back it up now",
			view({ health: "failing", text: "This drive is failing: 152 errors." }),
		],
	] as const)("%s opened in a new tab keeps the sheet", async (name, of) => {
		answer([of], boxes(false));
		renderNative(`/disk/drives/local/${of.key}`, {
			device: "phone",
			features: [...FEATURES, "activity"],
		});
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		const link = within(sheet).getByRole("link", { name: new RegExp(name) });
		for (const key of ["metaKey", "ctrlKey", "shiftKey"])
			fireEvent.click(link, { [key]: true });
		// long enough for the sheet to have gone
		await new Promise((done) => setTimeout(done, 50));
		expect(screen.getByRole("dialog", { name: "NVMe SSD 1 TB" })).toBeTruthy();
	});

	it.each([
		["See which apps write", view()],
		[
			"Back it up now",
			view({ health: "failing", text: "This drive is failing: 152 errors." }),
		],
	] as const)("%s leaves no sheet over the next app", async (name, of) => {
		const user = userEvent.setup();
		answer([of], boxes(false));
		renderNative(`/disk/drives/local/${of.key}`, {
			device: "phone",
			features: [...FEATURES, "activity"],
		});
		const sheet = await screen.findByRole("dialog", { name: "NVMe SSD 1 TB" });
		await user.click(
			within(sheet).getByRole("link", { name: new RegExp(name) }),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("dialog", { name: "NVMe SSD 1 TB" }),
			).toBeNull(),
		);
	});
});

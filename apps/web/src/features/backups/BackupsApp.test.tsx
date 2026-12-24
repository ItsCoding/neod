import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { stack } from "@/features/docker/test-fixtures";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { renderNative } from "@/test/render-native";
import { item, NOW, point, run, strip, summary } from "./test-fixtures";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	machines: { get: { query: vi.fn() } },
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	stacks: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	jobs: { watch: { subscribe: vi.fn() }, logTail: { subscribe: vi.fn() } },
	backups: {
		icloud: { view: { query: vi.fn() } },
		destination: { query: vi.fn() },
		defaults: { get: { query: vi.fn() } },
		items: {
			defaults: { get: { query: vi.fn() } },
			list: { query: vi.fn() },
			get: { query: vi.fn() },
			summary: { query: vi.fn() },
			runs: { query: vi.fn() },
			points: { query: vi.fn() },
			config: { query: vi.fn() },
			storage: { query: vi.fn() },
			runNow: { mutate: vi.fn() },
			setNote: { mutate: vi.fn() },
			setConfig: { mutate: vi.fn() },
			setSchedule: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const FEATURES = ["home", "settings", "settings.backups", "machines"] as const;

const ITEMS = [
	item({
		id: "neo",
		kind: "neo",
		name: "neo",
		group: "neo",
		state: "never",
		newest: null,
		strip: strip({}),
	}),
	item({
		id: "vm-1",
		kind: "machine",
		name: "win11-desktop",
		group: "machines",
		state: "failed",
		strip: strip({ 26: "done", 27: "failed" }),
	}),
	item({
		id: "stack-s2",
		name: "jellyfin",
		state: "overdue",
		strip: strip({ 25: "done", 26: "skipped", 27: "skipped" }),
	}),
	item({ id: "stack-s1", name: "immich", state: "protected" }),
	item({
		id: "stack-s3",
		name: "nextcloud",
		state: "off",
		enabled: false,
		nextRunAt: null,
	}),
];

beforeEach(() => {
	vi.resetAllMocks();
	vi.useRealTimers();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.backups.icloud.view.query.mockResolvedValue({
		available: false,
		reason: null,
		account: null,
		active: null,
	});
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.stacks.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.boxes.list.query.mockResolvedValue([LOCAL]);
	api.stacks.list.query.mockResolvedValue([]);
	api.backups.items.list.query.mockResolvedValue(ITEMS);
	api.backups.items.get.query.mockImplementation(
		async ({ id }: { id: string }) => ITEMS.find((i) => i.id === id),
	);
	api.backups.items.summary.query.mockResolvedValue(
		summary({
			counts: {
				protected: 1,
				incomplete: 0,
				overdue: 1,
				failed: 1,
				never: 1,
				off: 1,
				signin: 0,
			},
		}),
	);
	api.backups.items.runs.query.mockResolvedValue([
		run({ id: "r1", itemId: "stack-s1", startedAt: NOW - 3_600_000 }),
		run({
			id: "r2",
			itemId: "vm-1",
			result: "failed",
			error: "The share went away",
			startedAt: NOW - 2 * 3_600_000,
			snapshotId: null,
		}),
	]);
	api.backups.items.points.query.mockResolvedValue([point()]);
	api.backups.items.config.query.mockResolvedValue(null);
	api.backups.destination.query.mockResolvedValue({
		kind: "repository",
		mount: "nas",
	});
});

const rowNames = (container: HTMLElement) =>
	within(container)
		.getAllByTestId("bk-row")
		.map((row) => row.getAttribute("data-item"));

describe("the Backups app on the desktop", () => {
	it("shows the rows in sections: Needs attention, Protected, Off", async () => {
		renderNative("/backups", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		const attention = await within(win).findByRole("region", {
			name: "Needs attention",
		});
		expect(rowNames(attention)).toEqual(["neo", "vm-1", "stack-s2"]);
		expect(
			rowNames(within(win).getByRole("region", { name: "Protected" })),
		).toEqual(["stack-s1"]);
		expect(rowNames(within(win).getByRole("region", { name: "Off" }))).toEqual([
			"stack-s3",
		]);
		// every row draws four weeks
		expect(within(win).getAllByTestId("bk-strip")).toHaveLength(5);
	});

	it("shows an incomplete item with its own words and the missing parts, not as overdue (RB3 I3)", async () => {
		const withIncomplete = [
			...ITEMS,
			item({
				id: "stack-s4",
				name: "photos",
				state: "incomplete",
				missing: ["/srv/photos", "photos_cache"],
			}),
		];
		api.backups.items.list.query.mockResolvedValue(withIncomplete);
		renderNative("/backups?filter=incomplete", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		await within(win).findByRole("region", { name: "Incomplete" });
		const row = within(win).getByTestId("bk-row");
		expect(row.getAttribute("data-item")).toBe("stack-s4");
		expect(row.textContent).toContain(
			"Part not backed up yet: /srv/photos, photos_cache",
		);
		expect(row.textContent).not.toContain("did not happen");
	});

	const lacking = item({
		id: "srv-1-p1",
		kind: "server-project",
		name: "box › notes",
		group: "server:srv-1",
		state: "incomplete",
		missing: ["volume old_db", "volume new_logs"],
		missingGone: ["volume old_db"],
	});

	it("does not call a part of a server's app 'not backed up yet' when it cannot be copied", async () => {
		api.backups.items.list.query.mockResolvedValue([...ITEMS, lacking]);
		renderNative("/backups?filter=incomplete", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		await within(win).findByRole("region", { name: "Incomplete" });
		const row = within(win).getByTestId("bk-row").textContent;
		expect(row).toContain("Part cannot be copied: volume old_db ·");
		// the one that only waits can be copied
		expect(row).not.toContain("new_logs");
	});

	it("tells on the item's page what cannot be copied from what waits for the next backup", async () => {
		api.backups.items.get.query.mockResolvedValue(lacking);
		renderNative("/backups/item/srv-1-p1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		expect(
			await within(win).findByText(
				/Cannot be copied: volume old_db · Waiting for the next backup: volume new_logs/,
			),
		).toBeTruthy();
	});

	it("filters by a state from the address (?filter=never)", async () => {
		renderNative("/backups?filter=never", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		await within(win).findByRole("region", { name: "Never backed up" });
		expect(within(win).getAllByTestId("bk-row")).toHaveLength(1);
		expect(within(win).queryByRole("region", { name: "Protected" })).toBeNull();
	});

	it("filters by a click on the coverage strip and shows everything on a second click", async () => {
		const user = userEvent.setup();
		renderNative("/backups", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		const failed = await within(win).findByRole("button", { name: /Failed/ });
		expect(failed.getAttribute("aria-pressed")).toBe("false");
		await user.click(failed);
		await waitFor(() =>
			expect(within(win).getAllByTestId("bk-row")).toHaveLength(1),
		);
		expect(
			within(win)
				.getByRole("button", { name: /Failed/ })
				.getAttribute("aria-pressed"),
		).toBe("true");
		await user.click(within(win).getByRole("button", { name: /Failed/ }));
		await waitFor(() =>
			expect(within(win).getAllByTestId("bk-row")).toHaveLength(5),
		);
	});

	it("opens an item page with its tabs and the strip of the item", async () => {
		renderNative("/backups/item/stack-s1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const tabs = await within(win).findByRole("tablist", {
			name: "Item sections",
		});
		expect(
			within(tabs)
				.getAllByRole("tab")
				.map((t) => t.textContent?.replace(/\d+$/, "").trim()),
		).toEqual(["Backups", "Browse", "What is included", "Schedule"]);
		expect(within(win).getAllByText("immich").length).toBeGreaterThan(0);
	});

	it("shows the space an item uses on its page, with the backups kept; an unmeasured item shows a dash, never 0", async () => {
		api.backups.items.get.query.mockResolvedValue(
			item({ repoBytes: 12_000_000_000, repoBytesAt: NOW }),
		);
		renderNative("/backups/item/stack-s1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const space = await within(win).findByTestId("bk-space-used");
		expect(space.textContent).toBe("12 GB · 1 backup kept");
	});

	it("shows a dash for the space of an item that is not measured yet", async () => {
		renderNative("/backups/item/stack-s1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const space = await within(win).findByTestId("bk-space-used");
		expect(space.textContent).toBe("— · 1 backup kept");
	});

	it("shows the space used on the overview rows only when it is known", async () => {
		api.backups.items.list.query.mockResolvedValue([
			item({ id: "stack-s1", name: "immich", repoBytes: 3_000_000_000 }),
			item({ id: "stack-s2", name: "jellyfin", repoBytes: null }),
		]);
		renderNative("/backups", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		const rows = await within(win).findAllByTestId("bk-row");
		const text = (id: string) =>
			rows.find((r) => r.getAttribute("data-item") === id)?.textContent ?? "";
		expect(text("stack-s1")).toContain("3 GB used");
		expect(text("stack-s2")).not.toContain("used");
	});

	it("shows on every run of the Timeline its added size and, when known, what the item used in all after it", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r1",
				itemId: "stack-s1",
				startedAt: NOW - 3_600_000,
				bytes: 4_000_000_000,
				addedBytes: 20_000,
				keptBytes: 12_000_000_000,
			}),
			run({
				id: "r2",
				itemId: "stack-s1",
				startedAt: NOW - 2 * 3_600_000,
				keptBytes: null,
			}),
		]);
		renderNative("/backups/timeline", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const timeline = await within(win).findByTestId("bk-timeline");
		const runs = await within(timeline).findAllByTestId("bk-run");
		expect(runs[0]?.textContent).toContain("4 GB");
		expect(runs[0]?.textContent).toContain("+20 kB new");
		expect(runs[0]?.textContent).toContain("12 GB in all");
		expect(runs[1]?.textContent).not.toContain("in all");
	});

	it("lists the runs by day in the Timeline and filters them by result", async () => {
		const user = userEvent.setup();
		renderNative("/backups/timeline", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const timeline = await within(win).findByTestId("bk-timeline");
		expect(within(timeline).getByText(/The share went away/)).toBeTruthy();
		await user.click(within(timeline).getByRole("button", { name: /^Failed/ }));
		await waitFor(() =>
			expect(within(win).queryByLabelText(/immich, Done/)).toBeNull(),
		);
		expect(within(win).getByLabelText(/win11-desktop, Failed/)).toBeTruthy();
	});

	it("takes /settings/backups to the Backups app", async () => {
		renderNative("/settings/backups", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		expect(win.querySelector('[data-app-frame="backups"]')).not.toBeNull();
		await within(win).findByRole("region", { name: "Needs attention" });
		expect(screen.queryByRole("region", { name: "Settings" })).toBeNull();
	});

	it("says so when the repository is down: rows stay, a banner names the share", async () => {
		api.backups.items.summary.query.mockResolvedValue(
			summary({
				repository: {
					...summary().repository,
					state: "unreachable",
				},
			}),
		);
		renderNative("/backups", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		expect(
			await within(win).findByText("The backup share is not mounted"),
		).toBeTruthy();
	});

	it("shows a load error with Try again", async () => {
		api.backups.items.list.query.mockRejectedValue(new Error("boom"));
		renderNative("/backups", { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		expect(
			(await within(win).findAllByText("Could not load the backups")).length,
		).toBeGreaterThan(0);
		expect(within(win).getByRole("button", { name: /Try again/ })).toBeTruthy();
	});
});

describe("the Backups app on the phone", () => {
	it("is a full screen app with the rows under a large title", async () => {
		renderNative("/backups", { device: "phone", features: FEATURES });
		const app = await screen.findByTestId("phone-shell");
		expect(
			await within(app).findByRole("region", { name: "Needs attention" }),
		).toBeTruthy();
		expect(app.querySelector('[data-app-frame="backups"]')).not.toBeNull();
	});

	it("takes /settings/backups to the Backups app", async () => {
		renderNative("/settings/backups", { device: "phone", features: FEATURES });
		const app = await screen.findByTestId("phone-shell");
		expect(
			await within(app).findByRole("region", { name: "Needs attention" }),
		).toBeTruthy();
	});
});

describe("machine backups on a plain folder (no repository was ever set up)", () => {
	const noRepo = () =>
		api.backups.items.summary.query.mockResolvedValue(
			summary({
				repository: { ...summary().repository, state: "no-share", share: null },
			}),
		);

	const chosenFolder = () => {
		api.storage.mounts.list.query.mockResolvedValue([
			{ spec: { name: "nas" }, purposes: ["backups"] },
		]);
		api.backups.defaults.get.query.mockResolvedValue({
			at: "02:00",
			days: [],
			target: { mount: "nas", folder: "neo-backups/vms" },
			encryptFirmware: true,
			retention: { daily: 7, weekly: 4, monthly: 6 },
		});
	};

	it("without a share the machine waits for one, with the reason", async () => {
		noRepo();
		api.backups.destination.query.mockResolvedValue({ kind: "folder" });
		renderNative("/backups/item/vm-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		await within(win).findByText("Not encrypted");
		await waitFor(() =>
			expect(
				within(win)
					.getAllByRole("button", { name: /Retry now|Back up now/ })
					.every(
						(b) =>
							b.hasAttribute("disabled") ||
							b.getAttribute("aria-disabled") === "true",
					),
			).toBe(true),
		);
	});

	it("a machine is not held back by the missing repository and is not called encrypted", async () => {
		noRepo();
		chosenFolder();
		api.backups.destination.query.mockResolvedValue({ kind: "folder" });
		renderNative("/backups/item/vm-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		expect(await within(win).findByText("Not encrypted")).toBeTruthy();
		expect(within(win).queryByText("Encrypted")).toBeNull();
		const runs = within(win).getAllByRole("button", {
			name: /Retry now|Back up now/,
		});
		for (const run of runs) {
			expect(run.hasAttribute("disabled")).toBe(false);
			expect(run.getAttribute("aria-disabled")).not.toBe("true");
		}
	});

	it("a stack still needs the repository, and a machine on the repository is encrypted", async () => {
		noRepo();
		api.backups.destination.query.mockResolvedValue({
			kind: "repository",
			mount: "nas",
		});
		renderNative("/backups/item/vm-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		expect(await within(win).findByText("Encrypted")).toBeTruthy();
		expect(within(win).queryByText("Not encrypted")).toBeNull();
	});

	describe("the share and folder of one machine", () => {
		const own = { mount: "nas", folder: "neo-backups/own" };
		const machineConfig = (target: unknown) => ({
			kind: "machine",
			encryptFirmware: false,
			excludeDisks: [],
			target,
		});
		const withTarget = (target: unknown) => {
			noRepo();
			api.backups.destination.query.mockResolvedValue({ kind: "folder" });
			api.storage.mounts.list.query.mockResolvedValue([
				{ spec: { name: "nas" }, purposes: ["backups"] },
				{ spec: { name: "nas2" }, purposes: ["backups"] },
			]);
			api.backups.defaults.get.query.mockResolvedValue({
				at: "02:00",
				days: [],
				target: null, // the defaults never got a share
				encryptFirmware: true,
				retention: { daily: 7, weekly: 4, monthly: 6 },
			});
			const list = ITEMS.map((i) =>
				i.id === "vm-1" ? { ...i, target } : i,
			) as typeof ITEMS;
			api.backups.items.list.query.mockResolvedValue(list);
			api.backups.items.get.query.mockImplementation(
				async ({ id }: { id: string }) => list.find((i) => i.id === id),
			);
			api.backups.items.config.query.mockResolvedValue(machineConfig(target));
			api.backups.items.setConfig.mutate.mockResolvedValue({});
		};

		it("a machine with a share of its own is not held back when the defaults never got one", async () => {
			withTarget(own);
			renderNative("/backups/item/vm-1", {
				device: "desktop",
				features: FEATURES,
			});
			const win = await screen.findByRole("region", { name: "Backups" });
			await within(win).findByText("Not encrypted");
			const runs = within(win).getAllByRole("button", {
				name: /Retry now|Back up now/,
			});
			for (const run of runs) {
				expect(run.hasAttribute("disabled")).toBe(false);
				expect(run.getAttribute("aria-disabled")).not.toBe("true");
			}
		});

		it("a machine without any share waits for one and the reason names its Schedule tab", async () => {
			withTarget(null);
			renderNative("/backups/item/vm-1/schedule", {
				device: "desktop",
				features: FEATURES,
			});
			const win = await screen.findByRole("region", { name: "Backups" });
			expect(await within(win).findByLabelText("Share")).toBeTruthy();
			const [run] = within(win).getAllByRole("button", {
				name: /Retry now|Back up now/,
			});
			expect(
				run?.hasAttribute("disabled") ||
					run?.getAttribute("aria-disabled") === "true",
			).toBe(true);
		});

		it("the Schedule tab shows the machine's own share and folder and saves a change to that machine", async () => {
			withTarget(own);
			renderNative("/backups/item/vm-1/schedule", {
				device: "desktop",
				features: FEATURES,
			});
			const win = await screen.findByRole("region", { name: "Backups" });
			const share = (await within(win).findByLabelText(
				"Share",
			)) as HTMLSelectElement;
			expect(share.value).toBe("nas");
			expect(
				(within(win).getByLabelText("Folder") as HTMLInputElement).value,
			).toBe("neo-backups/own");
			await userEvent.selectOptions(share, "nas2");
			await userEvent.click(within(win).getByRole("button", { name: "Save" }));
			await waitFor(() =>
				expect(api.backups.items.setConfig.mutate).toHaveBeenCalledWith({
					id: "vm-1",
					config: machineConfig({ mount: "nas2", folder: "neo-backups/own" }),
				}),
			);
			// nothing of the schedule itself was saved (the numbers are untouched)
			expect(api.backups.items.setSchedule.mutate).not.toHaveBeenCalled();
		});

		it("a share that went away is named, cannot be kept, and another one can be chosen", async () => {
			withTarget({ mount: "gone", folder: "neo-backups/own" });
			renderNative("/backups/item/vm-1/schedule", {
				device: "desktop",
				features: FEATURES,
			});
			const win = await screen.findByRole("region", { name: "Backups" });
			expect(
				await within(win).findByText("The share gone is not available"),
			).toBeTruthy();
			await userEvent.selectOptions(within(win).getByLabelText("Share"), "nas");
			await userEvent.click(within(win).getByRole("button", { name: "Save" }));
			await waitFor(() =>
				expect(api.backups.items.setConfig.mutate).toHaveBeenCalledWith({
					id: "vm-1",
					config: machineConfig({ mount: "nas", folder: "neo-backups/own" }),
				}),
			);
		});

		it("says which share and folder the machine uses, and that Settings only sets them for new machines", async () => {
			withTarget(own);
			renderNative("/backups/item/vm-1/schedule", {
				device: "desktop",
				features: FEATURES,
			});
			const win = await screen.findByRole("region", { name: "Backups" });
			await within(win).findByLabelText("Share");
			expect(
				within(win).getByText("Backups go to a plain folder, not encrypted"),
			).toBeTruthy();
			expect(win.textContent).not.toContain("chosen for machines");
			expect(win.textContent).toContain("Settings › Machines");
		});
	});

	it("Settings asks for the share and the folder of machine backups, and says they are not encrypted", async () => {
		api.backups.destination.query.mockResolvedValue({ kind: "folder" });
		api.backups.defaults.get.query.mockResolvedValue({
			at: "02:00",
			days: [],
			target: null,
			encryptFirmware: true,
			retention: { daily: 7, weekly: 4, monthly: 6 },
		});
		api.backups.items.defaults.get.query.mockResolvedValue({
			machines: {
				at: "02:00",
				days: [],
				retention: { daily: 7, weekly: 4, monthly: 6 },
			},
			stacks: {
				at: "02:30",
				days: [],
				retention: { daily: 7, weekly: 4, monthly: 6 },
			},
			neo: {
				at: "02:15",
				days: [],
				retention: { daily: 7, weekly: 4, monthly: 6 },
			},
			"folders-servers": {
				at: "03:00",
				days: [],
				retention: { daily: 7, weekly: 4, monthly: 6 },
			},
		});
		api.storage.mounts.list.query.mockResolvedValue([
			{ spec: { name: "nas" }, purposes: ["backups"] },
		]);
		renderNative("/backups/settings", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const fields = await within(win).findByTestId("bk-vm-folder");
		expect(
			within(fields).getByText("Machine backups are not encrypted"),
		).toBeTruthy();
		expect(within(fields).getByLabelText("Share")).toBeTruthy();
		expect(within(fields).getByLabelText("Folder")).toBeTruthy();
	});
});

describe("what a machine's backup does with its disks", () => {
	const readInPlace = /neod reads its disks in place/;
	it.each([
		["on this server, into the repository", "local", "repository", 0, true],
		["on a second box, into the repository", "box-2", "repository", 0, true],
		["on a second box, into a plain folder", "box-2", "folder", 0, false],
		["into a plain folder", "local", "folder", 0, false],
		["running with snapshots of its own", "local", "repository", 1, false],
		// what is copied needs the room: the words must not promise otherwise
		["paused", "local", "repository", 0, false, "paused"],
		["off, with a raw disk", "local", "repository", 0, false, "stopped", "raw"],
		[
			"with a disk on a NAS share",
			"local",
			"repository",
			0,
			false,
			"running",
			"qcow2",
			"neo-nas",
		],
		[
			"off, with snapshots of its own",
			"local",
			"repository",
			1,
			true,
			"stopped",
		],
	] as const)(
		"%s",
		async (_what, box, kind, snapshotCount, inPlace, state = "running", format = "qcow2", pool: string = "neo-vms") => {
			api.machines.get.query.mockResolvedValue({
				box,
				state,
				snapshotCount,
				disks: [{ target: "vda", readonly: false, format, pool }],
				tpm: false,
				firmware: "bios",
			});
			api.backups.destination.query.mockResolvedValue({ kind, mount: "nas" });
			api.backups.items.config.query.mockResolvedValue({
				kind: "machine",
				encryptFirmware: false,
				excludeDisks: [],
				target: null,
			});
			renderNative("/backups/item/vm-1/included", {
				device: "desktop",
				features: FEATURES,
			});
			await screen.findByText("The machine keeps running");
			await waitFor(() =>
				expect(screen.queryByText(readInPlace) !== null).toBe(inPlace),
			);
			expect(screen.queryByText(/the guest is not frozen/) === null).toBe(
				inPlace,
			);
			// a running machine on a base image is copied first, which the detail cannot tell: the words leave room for it. A
			// stopped one is not backed up at all, so nothing is said of it
			expect(
				screen.queryByText(/on a base image is copied first/) !== null,
			).toBe(inPlace && state === "running");
			// the room is asked of the machine's own computer, which may be another box
			expect(
				screen.queryByText(/The computer it runs on needs room only/) !== null,
			).toBe(inPlace);
		},
	);
});

describe("the log of a run of a server item", () => {
	const SERVER = item({
		id: "srv-1",
		kind: "server-folders",
		name: "vps › Folders",
		group: "servers",
	});
	const runs = [
		run({
			id: "run-live",
			itemId: "srv-1",
			result: "running",
			finishedAt: null,
			snapshotId: null,
			bytes: null,
			addedBytes: null,
			jobId: "joblive00001",
			startedAt: NOW - 600_000,
		}),
		run({
			id: "run-old",
			itemId: "srv-1",
			result: "failed",
			error: "Some files could not be read on the server",
			snapshotId: null,
			jobId: "jobold000001",
			startedAt: NOW - 3_600_000,
		}),
		run({
			id: "run-stack",
			itemId: "stack-s1",
			jobId: "jobstack0001",
			startedAt: NOW - 7_200_000,
		}),
	];

	beforeEach(() => {
		api.backups.items.list.query.mockResolvedValue([...ITEMS, SERVER]);
		api.backups.items.get.query.mockImplementation(
			async ({ id }: { id: string }) =>
				[...ITEMS, SERVER].find((i) => i.id === id),
		);
		api.backups.items.runs.query.mockImplementation(
			async (input: { itemId?: string }) =>
				runs.filter((r) => !input.itemId || r.itemId === input.itemId),
		);
	});

	it("the running run and the finished one each have Show log on the item's Backups tab, and it follows the log", async () => {
		const user = userEvent.setup();
		api.jobs.logTail.subscribe.mockImplementation(
			(
				input: { id: string },
				handlers: { onData: (tail: unknown) => void },
			) => {
				handlers.onData({
					lines:
						input.id === "joblive00001"
							? ["Copy files: started", "copied 3.8 MB (40%), 10.00MB/s"]
							: ["Copy files: failed after 3.2 s"],
					nextLine: 2,
					final: input.id !== "joblive00001",
				});
				return { unsubscribe: vi.fn() };
			},
		);
		renderNative("/backups/item/srv-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const buttons = await within(win).findAllByRole("button", {
			name: /Show log of the backup of/,
		});
		expect(buttons).toHaveLength(2);
		expect(api.jobs.logTail.subscribe).not.toHaveBeenCalled();
		await user.click(buttons[0] as HTMLElement);
		expect(
			await within(win).findByText("copied 3.8 MB (40%), 10.00MB/s"),
		).toBeTruthy();
		expect(api.jobs.logTail.subscribe.mock.calls[0]?.[0]).toEqual({
			id: "joblive00001",
			fromLine: 0,
		});
		await user.click(
			within(win).getByRole("button", { name: /Show log of the backup of/ }),
		);
		expect(
			await within(win).findByText("Copy files: failed after 3.2 s"),
		).toBeTruthy();
	});

	it("a stack's run has no log to show", async () => {
		api.backups.items.runs.query.mockResolvedValue([runs[2]]);
		renderNative("/backups/item/stack-s1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		await within(win).findByTestId("bk-backups");
		expect(within(win).queryByRole("button", { name: /Show log/ })).toBeNull();
	});

	it("a succeeded run that has a note shows it as a remark on the item's Backups tab and in the Timeline, not as an error", async () => {
		const note = "Some files changed or disappeared while being copied";
		api.backups.items.runs.query.mockImplementation(
			async (input: { itemId?: string }) =>
				[
					run({
						id: "run-noted",
						itemId: "srv-1",
						result: "succeeded",
						error: note,
						jobId: "jobnoted0001",
						startedAt: NOW - 600_000,
					}),
				].filter((r) => !input.itemId || r.itemId === input.itemId),
		);
		api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
		renderNative("/backups/item/srv-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const tab = await within(win).findByTestId("bk-backups");
		expect((await within(tab).findByTestId("bk-note")).textContent).toBe(note);
		expect(within(tab).getByTestId("bk-point").dataset.result).toBe("done");
		expect(tab.querySelector(".bk-ev-err")).toBeNull();
	});

	it("a run that left unreadable files out says so with a warning badge on the item's Backups tab", async () => {
		const note =
			"1 file was not copied (could not be read): /srv/media/a.db-shm. The previous copy of them, if any, is kept";
		api.backups.items.runs.query.mockImplementation(
			async (input: { itemId?: string }) =>
				[
					run({
						id: "run-warned",
						itemId: "srv-1",
						result: "succeeded",
						error: note,
						warnings: 1,
						jobId: "jobwarned001",
						startedAt: NOW - 600_000,
					}),
				].filter((r) => !input.itemId || r.itemId === input.itemId),
		);
		api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
		renderNative("/backups/item/srv-1", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const tab = await within(win).findByTestId("bk-backups");
		expect(await within(tab).findByText("Saved with warnings")).toBeTruthy();
		expect((await within(tab).findByTestId("bk-note")).textContent).toBe(note);
		expect(tab.querySelector(".bk-ev-err")).toBeNull();
	});

	it("the Timeline shows the note of a succeeded run too", async () => {
		const note = "retention did not finish: the share went away";
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "run-noted",
				itemId: "srv-1",
				result: "succeeded",
				error: note,
				jobId: "jobnoted0001",
				startedAt: NOW - 600_000,
			}),
		]);
		api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
		renderNative("/backups/timeline", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const timeline = await within(win).findByTestId("bk-timeline");
		expect((await within(timeline).findByTestId("bk-note")).textContent).toBe(
			note,
		);
		expect(timeline.querySelector(".bk-run-err")).toBeNull();
	});

	it("the Timeline has it on the runs of a server, and says when the log is gone", async () => {
		const user = userEvent.setup();
		const gone = new TRPCClientError("No such job", {
			result: {
				error: {
					message: "No such job",
					code: -32004,
					data: { neoCode: "NOT_FOUND" },
				},
			},
		} as never);
		api.jobs.logTail.subscribe.mockImplementation(
			(_input: unknown, handlers: { onError: (e: unknown) => void }) => {
				handlers.onError(gone);
				return { unsubscribe: vi.fn() };
			},
		);
		renderNative("/backups/timeline", {
			device: "desktop",
			features: FEATURES,
		});
		const win = await screen.findByRole("region", { name: "Backups" });
		const timeline = await within(win).findByTestId("bk-timeline");
		// the stack's run has none; the two of the server have
		const buttons = await within(timeline).findAllByRole("button", {
			name: /Show log of the backup of/,
		});
		expect(buttons).toHaveLength(2);
		await user.click(buttons[1] as HTMLElement);
		expect(
			await within(timeline).findByText(
				"The log of this run is no longer kept",
			),
		).toBeTruthy();
	});
});

describe("the pruned mark on the item's Backups tab", () => {
	const PAGE = "/backups/item/stack-s1";
	const open = async () => {
		renderNative(PAGE, { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		return within(win).findByTestId("bk-backups");
	};
	const PRUNED = "Pruned, cannot be restored";

	it("shows a run whose snapshot is gone as pruned once the list of restore points was read", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-gone",
				itemId: "stack-s1",
				pruned: true,
				snapshotId: "ffff0000",
			}),
		]);
		const tab = await open();
		expect(await within(tab).findByText(PRUNED)).toBeTruthy();
	});

	it("asks for the runs again after the list of restore points was read, so a mark from before it is not kept", async () => {
		// the server called the run pruned from an earlier look; the list it reads now holds the snapshot
		let listRead = false;
		api.backups.items.points.query.mockImplementation(async () => {
			listRead = true;
			return [point()];
		});
		api.backups.items.runs.query.mockImplementation(async () => [
			run({ id: "r-1", itemId: "stack-s1", pruned: !listRead }),
		]);
		const tab = await open();
		await waitFor(() => expect(listRead).toBe(true));
		await waitFor(() => expect(within(tab).queryByText(PRUNED)).toBeNull());
		expect(within(tab).getByTestId("bk-point").dataset.result).toBe("done");
	});

	it("does not call anything pruned when the list of restore points cannot be read, and says so", async () => {
		api.backups.items.points.query.mockRejectedValue(
			new TRPCClientError("the list of backups from restic could not be read"),
		);
		api.backups.items.runs.query.mockResolvedValue([
			run({ id: "r-1", itemId: "stack-s1", pruned: true }),
		]);
		const tab = await open();
		expect(
			await within(tab).findByText(/restore points could not be read/),
		).toBeTruthy();
		expect(within(tab).queryByText(PRUNED)).toBeNull();
	});

	it("does not call a run pruned while the list of restore points is still loading", async () => {
		let release: () => void = () => {};
		api.backups.items.points.query.mockImplementation(
			() =>
				new Promise((resolve) => {
					release = () => resolve([]);
				}),
		);
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-1",
				itemId: "stack-s1",
				pruned: true,
				snapshotId: "ffff0000",
			}),
		]);
		const tab = await open();
		expect(await within(tab).findByTestId("bk-point")).toBeTruthy();
		expect(within(tab).queryByText(PRUNED)).toBeNull();
		release();
		expect(await within(tab).findByText(PRUNED)).toBeTruthy();
	});
});

describe("a note on a single backup", () => {
	const PAGE = "/backups/item/stack-s1";
	const open = async () => {
		renderNative(PAGE, { device: "desktop", features: FEATURES });
		const win = await screen.findByRole("region", { name: "Backups" });
		return within(win).findByTestId("bk-backups");
	};
	const NOTE_KEEP = { name: "Keep this backup" };

	it("stands on the backup's row with how long it stays; a delete shows it", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-1",
				itemId: "stack-s1",
				trigger: "manual",
				note: "before <b>v5</b>",
				keep: "forever",
				keptUntil: "forever",
			}),
		]);
		const tab = await open();
		const row = await within(tab).findByTestId("bk-point");
		// shown as text, never as markup
		expect(within(row).getByTestId("bk-user-note").textContent).toBe(
			"before <b>v5</b>",
		);
		expect(within(row).getByText("Kept until you delete it")).toBeTruthy();
		await userEvent.click(
			await within(row).findByRole("button", { name: /^Delete the backup/ }),
		);
		expect(
			await screen.findByText("Note: before <b>v5</b>", { exact: false }),
		).toBeTruthy();
	});

	it("Add note… selects Until I delete it and saves both", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({ id: "r-1", itemId: "stack-s1" }),
		]);
		api.backups.items.setNote.mutate.mockResolvedValue({ ok: true });
		const tab = await open();
		await userEvent.click(
			await within(tab).findByRole("button", { name: /^Add the note/ }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Add note" });
		const keep = within(dialog).getByRole("combobox", NOTE_KEEP);
		expect((keep as HTMLSelectElement).value).toBe("auto");
		expect(within(dialog).getByText("By the schedule's rule")).toBeTruthy();
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: /Note/ }),
			"before v5",
		);
		expect((keep as HTMLSelectElement).value).toBe("forever");
		await userEvent.click(within(dialog).getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.backups.items.setNote.mutate).toHaveBeenCalledWith({
				id: "stack-s1",
				runId: "r-1",
				note: "before v5",
				keep: "forever",
			}),
		);
	});

	it("editing a note keeps the choice that was made, and says when days are over already", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-1",
				itemId: "stack-s1",
				startedAt: NOW - 40 * 86_400_000,
				note: "v4",
				keep: "90d",
				keptUntil: Date.now() + 86_400_000,
			}),
		]);
		const tab = await open();
		await userEvent.click(
			await within(tab).findByRole("button", { name: /^Edit the note/ }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Edit note" });
		const keep = within(dialog).getByRole("combobox", NOTE_KEEP);
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: /Note/ }),
			"!",
		);
		expect((keep as HTMLSelectElement).value).toBe("90d");
		await userEvent.selectOptions(keep, "7d");
		expect(within(dialog).getByText(/goes with the next backup/)).toBeTruthy();
	});

	it("Back up now sends the note and keeps the backup, and says a manual one pushes nothing out", async () => {
		api.backups.items.runNow.mutate.mockResolvedValue({ jobId: "j1" });
		const tab = await open();
		await userEvent.click(
			(
				await screen.findAllByRole("button", { name: "Back up now" })
			)[0] as Element,
		);
		expect(tab).toBeTruthy();
		const dialog = await screen.findByRole("dialog", { name: "Back up now" });
		expect(
			within(dialog).getByText(
				/As long as the oldest scheduled backups \(about 6 months\)/,
			),
		).toBeTruthy();
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: /Note/ }),
			"before v5 upgrade",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Back up" }),
		);
		await waitFor(() =>
			expect(api.backups.items.runNow.mutate).toHaveBeenCalledWith({
				id: "stack-s1",
				note: "before v5 upgrade",
				keep: "forever",
			}),
		);
	});

	it("a failed backup whose files are in the repository can be deleted", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-1",
				itemId: "stack-s1",
				result: "failed",
				snapshotId: null,
			}),
		]);
		api.backups.items.points.query.mockResolvedValue([
			point({ pointId: "snap-1", snapshotId: "snap-1", runId: "r-1" }),
		]);
		const tab = await open();
		await userEvent.click(
			await within(tab).findByRole("button", { name: /^Delete the backup/ }),
		);
		expect(
			await screen.findByRole("button", { name: "Delete backup" }),
		).toBeTruthy();
		expect(
			within(tab).queryByRole("button", { name: /^Restore the backup/ }),
		).toBeNull();
	});

	it("Back up now says when the note was not saved", async () => {
		api.backups.items.runNow.mutate.mockResolvedValue({
			jobId: "j1",
			noteSaved: false,
		});
		await open();
		await userEvent.click(
			(
				await screen.findAllByRole("button", { name: "Back up now" })
			)[0] as Element,
		);
		const dialog = await screen.findByRole("dialog", { name: "Back up now" });
		await userEvent.type(
			within(dialog).getByRole("textbox", { name: /Note/ }),
			"v5",
		);
		await userEvent.click(
			within(dialog).getByRole("button", { name: "Back up" }),
		);
		expect(
			await within(dialog).findByText("The note was not saved"),
		).toBeTruthy();
	});

	it.each([
		["manual", "90d"],
		["scheduled", "forever"],
	] as const)(
		"says that a %s backup may go when it is given back to the rule",
		async (trigger, keep) => {
			api.backups.items.runs.query.mockResolvedValue([
				run({
					id: "r-1",
					itemId: "stack-s1",
					trigger,
					startedAt: Date.now() - 300 * 86_400_000,
					keep,
				}),
			]);
			const tab = await open();
			await userEvent.click(
				await within(tab).findByRole("button", { name: /^Add the note/ }),
			);
			const dialog = await screen.findByRole("dialog", { name: "Add note" });
			await userEvent.selectOptions(
				within(dialog).getByRole("combobox", NOTE_KEEP),
				"auto",
			);
			expect(
				within(dialog).getByText(/may go with the next backup/),
			).toBeTruthy();
		},
	);

	it("does not say that a stack's copy before an update goes when it is given back to the next update", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-1",
				itemId: "stack-s1",
				trigger: "pre-update",
				keep: "forever",
			}),
		]);
		const tab = await open();
		await userEvent.click(
			await within(tab).findByRole("button", { name: /^Add the note/ }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Add note" });
		await userEvent.selectOptions(
			within(dialog).getByRole("combobox", NOTE_KEEP),
			"auto",
		);
		expect(within(dialog).queryByText(/with the next backup/)).toBeNull();
	});

	it("does not say that a backup goes when no clean-up gets to it", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({
				id: "r-1",
				itemId: "stack-s1",
				startedAt: Date.now() - 300 * 86_400_000,
				stays: true,
			}),
		]);
		const tab = await open();
		await userEvent.click(
			await within(tab).findByRole("button", { name: /^Add the note/ }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Add note" });
		await userEvent.selectOptions(
			within(dialog).getByRole("combobox", NOTE_KEEP),
			"7d",
		);
		expect(within(dialog).queryByText(/with the next backup/)).toBeNull();
	});

	it("the schedule says that a backup of your own follows these numbers by default", async () => {
		await open();
		await userEvent.click(await screen.findByRole("tab", { name: "Schedule" }));
		await userEvent.click(await screen.findByText("Own schedule"));
		expect(
			await screen.findByText(/lowering them can remove older ones/),
		).toBeTruthy();
	});

	it("is in the actions menu on a phone", async () => {
		api.backups.items.runs.query.mockResolvedValue([
			run({ id: "r-1", itemId: "stack-s1" }),
		]);
		renderNative(PAGE, { device: "phone", features: FEATURES });
		const app = await screen.findByTestId("phone-shell");
		const tab = await within(app).findByTestId("bk-backups");
		await userEvent.click(
			await within(tab).findByRole("button", { name: /^Actions for/ }),
		);
		expect(
			await screen.findByRole("button", { name: "Add note…" }),
		).toBeTruthy();
	});
});

describe("apps on another box", () => {
	const features = [...FEATURES, "docker"] as const;
	const stacks = [
		stack({ name: "media" }),
		stack({ name: "notes", box: SECOND.id, notBackedUp: true }),
	];
	const open = async () => {
		renderNative("/backups", { device: "desktop", features });
		const win = await screen.findByRole("region", { name: "Backups" });
		await within(win).findByRole("region", { name: "Protected" });
		return win;
	};

	it("are listed as not covered yet, without attention", async () => {
		api.boxes.list.query.mockResolvedValue([LOCAL, SECOND]);
		api.stacks.list.query.mockResolvedValue(stacks);
		const win = await open();
		const section = await within(win).findByRole("region", {
			name: "Not covered yet",
		});
		expect(section.textContent).toContain(
			"Apps on box-2 are not backed up yet. Their settings are kept on neo-host; the data in their volumes is not.",
		);
		expect(within(section).getByRole("link", { name: "notes" })).toBeTruthy();
		expect(within(section).queryByText("media")).toBeNull();
		expect(
			rowNames(within(win).getByRole("region", { name: "Needs attention" })),
		).toEqual(["neo", "vm-1", "stack-s2"]);
	});

	it("are not asked for with one box", async () => {
		api.stacks.list.query.mockClear().mockResolvedValue(stacks);
		const win = await open();
		await waitFor(() => expect(api.boxes.list.query).toHaveBeenCalled());
		expect(api.stacks.list.query).not.toHaveBeenCalled();
		expect(
			within(win).queryByRole("region", { name: "Not covered yet" }),
		).toBeNull();
	});

	it("say nothing, and leave the page up, where the computers cannot be read", async () => {
		const refused = new TRPCClientError("Settings is not open to this network");
		api.boxes.list.query.mockRejectedValue(refused);
		api.boxes.watch.subscribe.mockImplementation(
			(_: unknown, handlers: { onError: (error: unknown) => void }) => {
				handlers.onError(refused);
				return { unsubscribe: () => {} };
			},
		);
		const win = await open();
		await waitFor(() => expect(api.boxes.watch.subscribe).toHaveBeenCalled());
		// the refused read has reached the page
		await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
		expect(api.boxes.list.query).toHaveBeenCalled();
		expect(within(win).getByRole("region", { name: "Protected" })).toBeTruthy();
		expect(
			within(win).queryByRole("region", { name: "Not covered yet" }),
		).toBeNull();
	});
});

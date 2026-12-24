import { CONFIRM_MESSAGE, type ICloudView } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LOCAL } from "@/features/settings/boxes/hardware/test-fixtures";
import "@/test/locale-en-gb";
import { renderNative } from "@/test/render-native";
import { item, strip, summary } from "../test-fixtures";

const api = vi.hoisted(() => ({
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	jobs: {
		watch: { subscribe: vi.fn() },
		logTail: { subscribe: vi.fn() },
		cancel: { mutate: vi.fn() },
	},
	backups: {
		icloud: {
			view: { query: vi.fn() },
			connect: { mutate: vi.fn() },
			update: { mutate: vi.fn() },
			setPassword: { mutate: vi.fn() },
			disconnect: { mutate: vi.fn() },
			test: { mutate: vi.fn() },
			verifyCode: { mutate: vi.fn() },
			folders: { query: vi.fn() },
			createFolder: { mutate: vi.fn() },
			immichTargets: { query: vi.fn() },
		},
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
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const FEATURES = ["home", "settings", "settings.backups"] as const;

const ICLOUD = item({
	id: "icloud",
	kind: "icloud",
	name: "iCloud",
	group: "cloud",
	newest: null,
	state: "never",
	strip: strip({}),
});

type Account = NonNullable<ICloudView["account"]>;
const account = (over: Partial<Account> = {}): Account => ({
	email: "me@example.com",
	destination: { share: null, folder: "me" },
	legacy: { share: null, folder: "me" },
	drive: null,
	photos: null,
	content: {
		photos: true,
		sharedLibrary: false,
		hidden: false,
		sharedAlbums: false,
		edited: false,
		drive: true,
		driveFolders: [],
	},
	immich: null,
	notifyBefore: true,
	headsUp: "ready",
	path: "/srv/icloud/me",
	disk: null,
	secretsReadable: true,
	signIn: null,
	lastTest: null,
	lastRun: null,
	...over,
});
type Active = NonNullable<ICloudView["active"]>;
const active = (over: Partial<Active> = {}): Active => ({
	jobId: "job-1",
	kind: "test",
	steps: [],
	phase: null,
	percent: null,
	lines: [],
	retryAt: null,
	code: null,
	progress: null,
	...over,
});
const view = (over: Partial<ICloudView> = {}): ICloudView => ({
	available: true,
	reason: null,
	account: account(),
	active: null,
	...over,
});

beforeEach(() => {
	vi.resetAllMocks();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.jobs.logTail.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.boxes.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.boxes.list.query.mockResolvedValue([LOCAL]);
	api.backups.destination.query.mockResolvedValue({ kind: "repository" });
	const schedule = {
		at: "03:30",
		days: [],
		retention: { daily: 7, weekly: 4, monthly: 6 },
	};
	api.backups.defaults.get.query.mockResolvedValue({
		...schedule,
		target: null,
		encryptFirmware: true,
	});
	api.backups.items.defaults.get.query.mockResolvedValue({
		machines: schedule,
		stacks: schedule,
		neo: schedule,
		"folders-servers": schedule,
	});
	api.backups.items.list.query.mockResolvedValue([ICLOUD]);
	api.backups.items.get.query.mockResolvedValue(ICLOUD);
	api.backups.items.summary.query.mockResolvedValue(
		summary({
			repository: {
				state: "missing",
				share: null,
				folder: null,
				bytes: null,
				snapshots: null,
				lastCheckAt: null,
				lastCheckOk: null,
			},
		}),
	);
	api.backups.items.runs.query.mockResolvedValue([]);
	api.backups.items.points.query.mockResolvedValue([]);
	api.backups.items.config.query.mockResolvedValue(null);
	api.backups.icloud.view.query.mockResolvedValue(view());
	api.backups.icloud.folders.query.mockImplementation(
		async ({ folder }: { folder: string }) => ({
			path: folder ? `/srv/icloud/${folder}` : "/srv/icloud",
			folders: folder ? [] : ["me"],
			disk: null,
		}),
	);
	for (const name of [
		"connect",
		"update",
		"setPassword",
		"disconnect",
		"verifyCode",
		"createFolder",
	] as const)
		api.backups.icloud[name].mutate.mockResolvedValue({ ok: true });
	api.backups.icloud.test.mutate.mockResolvedValue({ jobId: "job-1" });
	api.backups.icloud.immichTargets.query.mockResolvedValue([]);
	api.backups.items.runNow.mutate.mockResolvedValue({ jobId: "job-1" });
});

const open = (href: string) =>
	renderNative(href, { device: "desktop", features: FEATURES });

describe("connecting", () => {
	beforeEach(() => {
		api.backups.icloud.view.query.mockResolvedValue(view({ account: null }));
		api.backups.items.list.query.mockResolvedValue([]);
	});

	async function fill(user: ReturnType<typeof userEvent.setup>) {
		await user.click(
			await screen.findByRole("button", { name: "Connect iCloud…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Connect iCloud",
		});
		await user.type(
			within(dialog).getByLabelText("Apple ID"),
			"me@example.com",
		);
		await user.type(
			within(dialog).getByLabelText("Apple ID password"),
			"secret",
		);
		await user.click(await within(dialog).findByRole("button", { name: "me" }));
		await user.click(
			within(dialog).getByRole("checkbox", { name: /Hidden album/ }),
		);
		return dialog;
	}

	it("sends what was chosen, then tests the connection", async () => {
		const user = userEvent.setup();
		open("/backups/settings");
		const dialog = await fill(user);
		await user.click(
			within(dialog).getByRole("button", { name: "Connect and test" }),
		);
		await waitFor(() =>
			expect(api.backups.icloud.connect.mutate).toHaveBeenCalledWith({
				email: "me@example.com",
				password: "secret",
				destination: { share: null, folder: "me" },
				content: {
					photos: true,
					sharedLibrary: false,
					hidden: true,
					sharedAlbums: false,
					edited: false,
					drive: false,
					driveFolders: [],
				},
				immich: null,
				notifyBefore: true,
			}),
		);
		await waitFor(() =>
			expect(api.backups.icloud.test.mutate).toHaveBeenCalled(),
		);
	});

	it("can turn off the heads-up before a scheduled backup", async () => {
		const user = userEvent.setup();
		open("/backups/settings");
		const dialog = await fill(user);
		const heads = within(dialog).getByRole("switch", {
			name: /Tell me one minute before a scheduled backup/,
		});
		expect((heads as HTMLInputElement).checked).toBe(true);
		await user.click(heads);
		await user.click(
			within(dialog).getByRole("button", { name: "Connect and test" }),
		);
		await waitFor(() =>
			expect(api.backups.icloud.connect.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ notifyBefore: false }),
			),
		);
	});

	it("says nothing when the password confirmation is cancelled", async () => {
		api.backups.icloud.connect.mutate.mockRejectedValue(
			Object.assign(new TRPCClientError(CONFIRM_MESSAGE), {
				data: { code: "FORBIDDEN", neoCode: "FORBIDDEN" },
			}),
		);
		const user = userEvent.setup();
		open("/backups/settings");
		const dialog = await fill(user);
		await user.click(
			within(dialog).getByRole("button", { name: "Connect and test" }),
		);
		const confirm = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		expect(within(dialog).queryByRole("alert")).toBeNull();
		expect(api.backups.icloud.test.mutate).not.toHaveBeenCalled();
	});
});

describe("the item", () => {
	it("is backed up without a repository and offers no restore", async () => {
		const user = userEvent.setup();
		api.backups.items.list.query.mockResolvedValue([
			item({ ...ICLOUD, newest: { at: 1, bytes: 5, addedBytes: 5 } }),
		]);
		open("/backups");
		const row = await screen.findByTestId("bk-row");
		expect(within(row).queryByRole("button", { name: /Restore/ })).toBeNull();
		await user.click(
			within(row).getByRole("button", { name: "Back up iCloud now" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Back up now" });
		await user.click(within(dialog).getByRole("button", { name: "Back up" }));
		await waitFor(() =>
			expect(api.backups.items.runNow.mutate).toHaveBeenCalledWith({
				id: "icloud",
			}),
		);
	});

	it("asks for Apple's code and says when it was wrong", async () => {
		api.backups.icloud.view.query.mockResolvedValue(
			view({
				active: active({
					code: {
						method: "trusted_device",
						left: 2,
						rejected: true,
						resent: true,
					},
				}),
			}),
		);
		const user = userEvent.setup();
		open("/backups/item/icloud");
		expect(await screen.findByText(/That code was not accepted/)).toBeTruthy();
		await user.type(screen.getByLabelText("Apple verification code"), "123456");
		await user.click(screen.getByRole("button", { name: "Verify" }));
		await waitFor(() =>
			expect(api.backups.icloud.verifyCode.mutate).toHaveBeenCalledWith({
				jobId: "job-1",
				code: "123456",
			}),
		);
		await user.click(screen.getByRole("button", { name: "Stop" }));
		expect(api.jobs.cancel.mutate).toHaveBeenCalledWith({ id: "job-1" });
	});

	describe("while a job runs", () => {
		const show = (over: Partial<Active>) => {
			api.backups.icloud.view.query.mockResolvedValue(
				view({ active: active(over) }),
			);
			open("/backups/item/icloud");
			return screen.findByTestId("bk-icloud-run");
		};

		it("lists the named steps with the one that runs and the one that failed", async () => {
			const panel = await show({
				steps: [
					{
						id: "container",
						label: "Starting the iCloud container",
						state: "done",
					},
					{ id: "signin", label: "Signing in to Apple", state: "running" },
					{
						id: "code",
						label: "Waiting for your verification code",
						state: "running",
					},
				],
				phase: "signin",
			});
			const steps = within(panel).getByRole("list", { name: "Steps" });
			expect(
				within(steps)
					.getAllByRole("listitem")
					.map((li) => li.textContent),
			).toEqual([
				"Starting the iCloud container",
				"Signing in to Apple",
				"Waiting for your verification code",
			]);
			expect(within(panel).getByRole("status").textContent).toContain(
				"Waiting for your verification code",
			);
			// no total: the bar does not pretend to know
			const bar = within(panel).getByRole("progressbar");
			expect(bar.getAttribute("aria-valuenow")).toBeNull();
		});

		it("shows a percent, the counts and the place where the total is known", async () => {
			const panel = await show({
				kind: "sync",
				steps: [{ id: "library", label: "Copying photos", state: "running" }],
				phase: "library",
				percent: 14.57,
				progress: {
					checked: 1300,
					downloaded: 12,
					bytes: 3_400_000_000,
					skipped: 2,
					items: 1240,
					total: 8512,
					where: "2026-03",
				},
			});
			expect(
				within(panel).getByRole("progressbar").getAttribute("aria-valuenow"),
			).toBe("15");
			expect(within(panel).getByText(/Photos 1,240 of 8,512/)).toBeTruthy();
			expect(within(panel).getByText(/12 new \(3\.4 GB\)/)).toBeTruthy();
			expect(within(panel).getByText(/2 could not be saved/)).toBeTruthy();
			expect(within(panel).getByText("2026-03")).toBeTruthy();
		});

		it("shows a running count and no percent where no total is known", async () => {
			const panel = await show({
				kind: "sync",
				steps: [
					{ id: "drive", label: "Copying iCloud Drive", state: "running" },
				],
				phase: "drive",
				progress: {
					checked: 1234,
					downloaded: 0,
					bytes: 0,
					skipped: 0,
					items: 0,
					total: 8512,
					where: "Documents",
				},
			});
			expect(
				within(panel).getByRole("progressbar").getAttribute("aria-valuenow"),
			).toBeNull();
			expect(within(panel).getByText(/1,234 files checked/)).toBeTruthy();
			expect(panel.textContent).not.toMatch(/%/);
			expect(within(panel).getByText("Documents")).toBeTruthy();
		});

		it("shows the last lines as text, never as markup", async () => {
			const panel = await show({
				lines: ["Signed in", "<img src=x onerror=alert(1)> and <b>bold</b>"],
			});
			expect(within(panel).getByText("Signed in")).toBeTruthy();
			expect(
				within(panel).getByText("<img src=x onerror=alert(1)> and <b>bold</b>"),
			).toBeTruthy();
			expect(panel.querySelector("img, b")).toBeNull();
		});

		it("says when a scheduled run tries again, in the host's zone", async () => {
			const panel = await show({
				kind: "sync",
				steps: [
					{ id: "signin", label: "Signing in to Apple", state: "failed" },
					{ id: "retry", label: "Waiting to try again", state: "running" },
				],
				retryAt: Date.UTC(2026, 11, 17, 14, 35),
			});
			expect(within(panel).getByRole("status").textContent).toBe(
				"Waiting to try again at 14:35",
			);
			expect(within(panel).getAllByRole("listitem").at(-1)?.textContent).toBe(
				"Waiting to try again at 14:35",
			);
		});

		it("says it is starting before the job has said anything", async () => {
			const panel = await show({ kind: "sync" });
			expect(within(panel).getByRole("status").textContent).toBe("Starting…");
			expect(within(panel).queryByRole("list", { name: "Steps" })).toBeNull();
		});
	});

	it("says why it paused and takes a new password", async () => {
		api.backups.items.get.query.mockResolvedValue({
			...ICLOUD,
			state: "signin",
			nextRunAt: null,
		});
		api.backups.icloud.view.query.mockResolvedValue(
			view({
				account: account({
					signIn: { code: "invalid_credentials", at: 1 },
				}),
			}),
		);
		const user = userEvent.setup();
		open("/backups/item/icloud");
		expect(
			await screen.findByText(/Apple did not accept the Apple ID/),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Sign in again…" }));
		const dialog = await screen.findByRole("dialog", {
			name: "Sign in to Apple",
		});
		await user.type(
			within(dialog).getByLabelText("Apple ID password"),
			"new-one",
		);
		await user.click(within(dialog).getByRole("button", { name: "Sign in" }));
		await waitFor(() =>
			expect(api.backups.icloud.setPassword.mutate).toHaveBeenCalledWith({
				password: "new-one",
			}),
		);
		await waitFor(() =>
			expect(api.backups.icloud.test.mutate).toHaveBeenCalled(),
		);
	});

	it("shows the last test, chooses Drive folders and says what is left out", async () => {
		api.backups.icloud.view.query.mockResolvedValue(
			view({
				account: account({
					lastTest: {
						at: 1,
						error: null,
						driveFolders: ["Documents", "Work"],
						sharedLibrary: true,
						sharedAlbums: 2,
						immich: null,
					},
					lastRun: {
						at: 1,
						checked: 3,
						downloaded: 2,
						bytes: 8,
						skippedCount: 1,
						skipped: [{ path: "Drive/odd", reason: "unknown_type" }],
						versionsBytes: 2048,
						notes: ["no_shared_library"],
						immich: null,
					},
				}),
			}),
		);
		const user = userEvent.setup();
		open("/backups/item/icloud/included");
		expect(await screen.findByText(/Connection works/)).toBeTruthy();
		expect(screen.getByText(/Drive\/odd/)).toBeTruthy();
		expect(screen.getByText(/Not copied/)).toBeTruthy();
		await user.click(screen.getByLabelText("Work"));
		await user.click(
			screen.getByRole("button", { name: "Save the Drive choice" }),
		);
		await waitFor(() =>
			expect(api.backups.icloud.update.mutate).toHaveBeenCalledWith({
				destination: { share: null, folder: "me" },
				content: expect.objectContaining({ driveFolders: ["Documents"] }),
				immich: null,
			}),
		);
		await user.click(screen.getByRole("button", { name: "Disconnect…" }));
		const confirm = await screen.findByRole("dialog", { name: /Disconnect/ });
		await user.click(
			within(confirm).getByRole("button", { name: "Disconnect" }),
		);
		await waitFor(() =>
			expect(api.backups.icloud.disconnect.mutate).toHaveBeenCalled(),
		);
	});

	describe("the heads-up row", () => {
		const row = async (over: Partial<Account>) => {
			api.backups.icloud.view.query.mockResolvedValue(
				view({ account: account(over) }),
			);
			open("/backups/item/icloud/included");
			const label = await screen.findByText("Heads-up");
			return label.nextElementSibling?.textContent ?? "";
		};

		it("says what it does when it can arrive", async () => {
			expect(await row({})).toMatch(/before each scheduled sign-in/);
		});

		it("says when it is off on the item, off in Notifications, or has no device to reach", async () => {
			expect(await row({ notifyBefore: false })).toBe("Off");
		});

		it("does not claim it is on while nothing can arrive (kind off)", async () => {
			expect(await row({ headsUp: "kind-off" })).toMatch(
				/Switched off in Backups › Settings › Notifications/,
			);
		});

		it("does not claim it is on while nothing can arrive (no device)", async () => {
			expect(await row({ headsUp: "no-device" })).toMatch(
				/no device gets push messages/,
			);
		});
	});

	describe("what was saved", () => {
		const lastRun = {
			at: Date.UTC(2026, 11, 17, 3, 30),
			checked: 5300,
			downloaded: 12,
			bytes: 3_400_000_000,
			skippedCount: 2,
			skipped: [{ path: "Drive/odd", reason: "unknown_type" as const }],
			versionsBytes: null,
			notes: [],
			durationMs: 600_000,
			immich: null,
			summary: {
				photos: { items: 12_480, fresh: 7, bytes: 38_400_000_000 },
				albums: { count: 2, names: ["Trip", "Party"] },
				favorites: 311,
				drive: {
					folders: 3,
					files: 5204,
					fresh: 5,
					bytes: 2_100_000_000,
					top: [{ name: "Documents", files: 5204, bytes: 2_100_000_000 }],
					topCount: 1,
				},
			},
		};

		it("is on the page after a copy, with the list of what could not be saved one press away", async () => {
			api.backups.icloud.view.query.mockResolvedValue(
				view({ account: account({ lastRun }) }),
			);
			const user = userEvent.setup();
			open("/backups/item/icloud/included");
			const card = await screen.findByTestId("bk-icloud-saved");
			expect(within(card).getByText(/took 10 min/)).toBeTruthy();
			expect(card.textContent).toContain("12,480 pictures");
			expect(card.textContent).toContain("5,204 files in 3 folders");
			expect(within(card).getByText("2 items could not be saved")).toBeTruthy();
			await user.click(
				within(card).getByRole("button", { name: "Show the list" }),
			);
			expect(document.activeElement?.id).toBe("bk-icloud-skipped");
			// the list that gets the focus has a name
			expect(
				screen.getByRole("list", { name: "Items that could not be saved" }),
			).toBe(document.activeElement);
		});

		it("says there is nothing yet before the first copy", async () => {
			open("/backups/item/icloud/included");
			const card = await screen.findByTestId("bk-icloud-saved");
			expect(card.textContent).toContain("Nothing has been copied yet");
		});

		it("shows a short line in the Overview row", async () => {
			api.backups.icloud.view.query.mockResolvedValue(
				view({ account: account({ lastRun }) }),
			);
			api.backups.items.list.query.mockResolvedValue([
				{
					...ICLOUD,
					state: "protected",
					newest: { at: lastRun.at, bytes: 8, addedBytes: 3_400_000_000 },
				},
			]);
			open("/backups");
			const line = await screen.findByTestId("bk-saved-line");
			expect(line.textContent).toBe(
				"12,480 pictures · 5,204 files · +3.4 GB new",
			);
		});
	});

	it("has no retention to set: nothing is ever deleted from the archive", async () => {
		open("/backups/item/icloud/schedule");
		expect(await screen.findByTestId("bk-schedule")).toBeTruthy();
		expect(screen.queryByText("Keep")).toBeNull();
		expect(screen.queryByText(/keeps 7 daily/)).toBeNull();
		expect(screen.getByText(/nothing is deleted from it/i)).toBeTruthy();
	});
});

describe("an archive on this host", () => {
	const GB = 1e9;
	const disk = {
		freeBytes: 900 * GB,
		totalBytes: 1000 * GB,
		reserveBytes: 100 * GB,
		withNeo: true,
	};

	it("says what the disk holds and prefers a NAS share when choosing the folder", async () => {
		api.backups.icloud.view.query.mockResolvedValue(view({ account: null }));
		api.backups.items.list.query.mockResolvedValue([]);
		api.backups.icloud.folders.query.mockImplementation(
			async ({ share }: { share: string | null }) => ({
				path: "/srv/icloud",
				folders: [],
				disk: share === null ? disk : null,
			}),
		);
		const user = userEvent.setup();
		open("/backups/settings");
		await user.click(
			await screen.findByRole("button", { name: "Connect iCloud…" }),
		);
		const dialog = await screen.findByRole("dialog", {
			name: "Connect iCloud",
		});
		const note = await within(dialog).findByText(/This host's disk has/);
		expect(note.textContent).toContain("900 GB free of 1 TB");
		expect(note.textContent).toContain("neod keeps 100 GB free");
		expect(note.textContent).toMatch(/NAS share is better/);
	});

	it("warns before the first copy", async () => {
		api.backups.icloud.view.query.mockResolvedValue(
			view({ account: account({ disk }) }),
		);
		const user = userEvent.setup();
		api.backups.items.list.query.mockResolvedValue([ICLOUD]);
		open("/backups");
		await user.click(
			await screen.findByRole("button", { name: "Back up iCloud now" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Back up now" });
		expect(
			await within(dialog).findByText(/This host's disk has/),
		).toBeTruthy();
	});

	it("says nothing when the archive is not on this host's disk", async () => {
		api.backups.icloud.view.query.mockResolvedValue(view());
		const user = userEvent.setup();
		open("/backups");
		await user.click(
			await screen.findByRole("button", { name: "Back up iCloud now" }),
		);
		const dialog = await screen.findByRole("dialog", { name: "Back up now" });
		await within(dialog).findByText(/neod signs in to Apple/);
		expect(within(dialog).queryByText(/This host's disk has/)).toBeNull();
	});
});

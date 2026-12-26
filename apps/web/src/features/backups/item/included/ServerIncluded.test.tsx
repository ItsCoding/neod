import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { item, summary } from "../../test-fixtures";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	host: { info: { query: vi.fn() } },
	storage: { mounts: { list: { query: vi.fn() } } },
	jobs: { watch: { subscribe: vi.fn() } },
	machines: { get: { query: vi.fn() } },
	backups: {
		destination: { query: vi.fn() },
		servers: { list: { query: vi.fn() } },
		defaults: { get: { query: vi.fn() } },
		items: {
			defaults: { get: { query: vi.fn() } },
			list: { query: vi.fn() },
			get: { query: vi.fn() },
			summary: { query: vi.fn() },
			runs: { query: vi.fn() },
			points: { query: vi.fn() },
			config: { query: vi.fn() },
			setConfig: { mutate: vi.fn() },
			dumps: { query: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

// What a container of a server that Compose did not start offers on its "What is included" tab (S2).

const FEATURES = ["home", "settings", "settings.backups", "machines"] as const;
const CONTAINER = item({
	id: "srv-0123456789ab-c1a2b3c4",
	kind: "server-container",
	name: "home › notes-db",
	group: "server:srv-0123456789ab",
});

const config = {
	kind: "server-container",
	container: "notes-db",
	volumes: [{ name: "notes_pg", enabled: true }],
	bindMounts: [{ source: "/srv/notes", enabled: true }],
	stopDuringBackup: false,
	commands: {},
	dumps: [
		{ service: "notes-db", engine: "postgres", enabled: true, running: true },
	],
};

beforeEach(() => {
	vi.resetAllMocks();
	vi.useRealTimers();
	api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "t" });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.storage.mounts.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.backups.items.summary.query.mockResolvedValue(summary());
	api.backups.items.runs.query.mockResolvedValue([]);
	api.backups.items.points.query.mockResolvedValue([]);
	api.backups.items.list.query.mockResolvedValue([CONTAINER]);
	api.backups.items.get.query.mockResolvedValue(CONTAINER);
	api.backups.items.setConfig.mutate.mockResolvedValue(undefined);
	api.backups.destination.query.mockResolvedValue({
		kind: "repository",
		mount: "nas",
	});
	api.backups.servers.list.query.mockResolvedValue({
		servers: [{ id: "srv-0123456789ab" }],
		localRsync: true,
		keyAvailable: true,
	});
	api.backups.items.config.query.mockResolvedValue(config);
});

async function open() {
	renderNative(`/backups/item/${CONTAINER.id}/included`, {
		device: "desktop",
		features: FEATURES,
	});
	return await within(
		await screen.findByRole("region", { name: "Backups" }),
	).findByText("Volumes");
}

describe("the included tab of a container", () => {
	it("says container where a project says project, and has no project folder", async () => {
		await open();
		expect(
			await screen.findByRole("switch", { name: "Back up volume notes_pg" }),
		).toBeTruthy();
		expect(
			screen.getByRole("switch", { name: "Back up the folder /srv/notes" }),
		).toBeTruthy();
		expect(
			screen.getByRole("switch", {
				name: "Stop the container during its backup",
			}),
		).toBeTruthy();
		expect(screen.queryByText("Project folder")).toBeNull();
		expect(screen.queryByText(/compose file/)).toBeNull();
		expect(
			screen.getByText(
				"Folders of the server that the container uses directly.",
			),
		).toBeTruthy();
		// the database is listed under the container's own name
		expect(await screen.findByTestId("bk-dumps")).toBeTruthy();
		expect(
			screen.getByRole("switch", { name: "Dump the database of notes-db" }),
		).toBeTruthy();
	});

	it("keeps a typed command on the phone: the dock icon does not leave it", async () => {
		const user = userEvent.setup();
		renderNative(`/backups/item/${CONTAINER.id}/included`, {
			device: "phone",
			features: FEATURES,
		});
		const before = await screen.findByLabelText(/Before the backup/);
		await user.type(before, "sync");
		await user.click(
			within(screen.getByRole("navigation", { name: "Dock" })).getByRole(
				"button",
				{ name: "Backups" },
			),
		);
		expect(
			await screen.findByText("This screen has unsaved work"),
		).toBeTruthy();
		expect((before as HTMLInputElement).value).toBe("sync");
	});

	it("a switch sends the container's configuration as it is, with its kind", async () => {
		const user = userEvent.setup();
		await open();
		await user.click(
			await screen.findByRole("switch", {
				name: "Stop the container during its backup",
			}),
		);
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		const sent = api.backups.items.setConfig.mutate.mock.calls[0]?.[0] as {
			id: string;
			config: Record<string, unknown>;
		};
		expect(sent.id).toBe(CONTAINER.id);
		expect(sent.config).toMatchObject({
			kind: "server-container",
			container: "notes-db",
			stopDuringBackup: true,
			volumes: [{ name: "notes_pg", enabled: true }],
		});
		expect("projectDir" in sent.config).toBe(false);
	});

	it("shows an unnamed volume by what it is, with the long name small, and what neod changed", async () => {
		const name = "a1".repeat(32);
		api.backups.items.config.query.mockResolvedValue({
			...config,
			volumes: [
				{
					name,
					enabled: true,
					mounts: [{ service: null, path: "/var/cache/notes" }],
					isNew: true,
				},
				{ name: "notes_pg", enabled: true, gone: true },
			],
			changes: {
				at: Date.UTC(2026, 11, 24, 2, 30),
				lines: ["New and included: unnamed volume at /var/cache/notes"],
			},
		});
		await open();
		expect(
			await screen.findByText("Unnamed volume at /var/cache/notes"),
		).toBeTruthy();
		expect(screen.getByText(name)).toBeTruthy();
		expect(
			screen.getByRole("switch", {
				name: "Back up volume Unnamed volume at /var/cache/notes",
			}),
		).toBeTruthy();
		expect(screen.getByText(/New: found on the server/)).toBeTruthy();
		expect(screen.getByText(/Cannot be copied now/)).toBeTruthy();
		expect(screen.getByText(/Changed by neod, last on/)).toBeTruthy();
		expect(
			screen.getByText("New and included: unnamed volume at /var/cache/notes."),
		).toBeTruthy();
	});

	it("takes a switched-off volume that is gone off the list, and offers that for no other", async () => {
		const user = userEvent.setup();
		api.backups.items.config.query.mockResolvedValue({
			...config,
			volumes: [
				{ name: "old_db", enabled: false, gone: true },
				{ name: "notes_pg", enabled: true, gone: true },
				{ name: "notes_cache", enabled: false },
			],
		});
		await open();
		const buttons = await screen.findAllByRole("button", {
			name: /from the list$/,
		});
		expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
			"Remove old_db from the list",
		]);
		await user.click(buttons[0] as HTMLElement);
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		const sent = api.backups.items.setConfig.mutate.mock.calls[0]?.[0] as {
			config: { volumes: { name: string }[] };
		};
		expect(sent.config.volumes.map((v) => v.name)).toEqual([
			"notes_pg",
			"notes_cache",
		]);
	});

	async function typeCommand(user: UserEvent, text: string) {
		await open();
		const before = (await screen.findByLabelText(
			/Before the backup/,
		)) as HTMLInputElement;
		await user.type(before, text);
		await user.click(screen.getByRole("button", { name: "Save the commands" }));
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		return before;
	}

	/** A save that stays under way; neod then keeps what was sent. */
	function heldSave() {
		let finish: () => void = () => {};
		api.backups.items.setConfig.mutate.mockImplementation(
			(sent: { config: object }) =>
				new Promise((resolve) => {
					finish = () => {
						api.backups.items.config.query.mockResolvedValue(sent.config);
						resolve(undefined);
					};
				}),
		);
		return () => act(async () => finish());
	}

	it("shows a command as neod keeps it after a save, without a notice", async () => {
		const user = userEvent.setup();
		const finishSave = heldSave();
		const before = await typeCommand(user, "sync ");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		await finishSave();
		await waitFor(() => expect(before.value).toBe("sync"));
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(
			screen
				.getByRole("button", { name: "Save the commands" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("keeps a command typed on while its save ran", async () => {
		const user = userEvent.setup();
		const finishSave = heldSave();
		const before = await typeCommand(user, "sync");
		await user.type(before, " -f");
		await finishSave();
		expect(before.value).toBe("sync -f");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});

	it("keeps a typed command when the save fails", async () => {
		const user = userEvent.setup();
		let fail: () => void = () => {};
		api.backups.items.setConfig.mutate.mockImplementation(
			() =>
				new Promise((_, reject) => {
					fail = () => reject(new Error("No answer"));
				}),
		);
		const before = await typeCommand(user, "sync");
		await act(async () => fail());
		expect(await screen.findByText("The change was not saved")).toBeTruthy();
		expect(before.value).toBe("sync");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});

	it("a container without a database says so", async () => {
		api.backups.items.config.query.mockResolvedValue({ ...config, dumps: [] });
		await open();
		expect(
			await screen.findByText(
				"This container is not a Postgres, MySQL or MariaDB database.",
			),
		).toBeTruthy();
	});
});

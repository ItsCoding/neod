import { UNREAD_COMPOSE, UNREAD_DEPLOYED } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { item, summary } from "../../test-fixtures";
import { bindNote } from "./StackIncluded";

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

const FEATURES = ["home", "settings", "settings.backups", "machines"] as const;
const STACK = item({ id: "stack-s1", name: "immich", state: "protected" });

const gone = {
	source: "/mnt/usb/photos",
	enabled: true,
	problem: "The folder does not exist on this host",
	file: false,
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
	api.backups.items.list.query.mockResolvedValue([STACK]);
	api.backups.items.get.query.mockResolvedValue(STACK);
	api.backups.items.setConfig.mutate.mockResolvedValue(undefined);
	api.backups.destination.query.mockResolvedValue({
		kind: "repository",
		mount: "nas",
	});
	api.backups.servers.list.query.mockResolvedValue({
		servers: [],
		localRsync: true,
		keyAvailable: true,
	});
	api.backups.items.config.query.mockResolvedValue({
		kind: "stack",
		stack: "immich",
		volumes: [{ name: "pgdata", enabled: true, nfs: false }],
		projectDir: true,
		stopDuringBackup: false,
		bindMounts: [gone],
	});
});

async function open() {
	renderNative("/backups/item/stack-s1/included", {
		device: "desktop",
		features: FEATURES,
	});
	const win = await screen.findByRole("region", { name: "Backups" });
	return await within(win).findByTestId("bk-binds");
}

describe("a switched-on bind mount that cannot be read (RB3 I2)", () => {
	it("says so, keeps the switch clickable, and turns it off", async () => {
		const user = userEvent.setup();
		const binds = await open();
		expect(
			within(binds).getByText(/Switched on, but not backed up/),
		).toBeTruthy();
		expect(within(binds).getByText(/the folder does not exist/)).toBeTruthy();
		const sw = within(binds).getByRole("switch", {
			name: "Back up bind mount /mnt/usb/photos",
		}) as HTMLInputElement;
		expect(sw.checked).toBe(true);
		expect(sw.disabled).toBe(false);
		await user.click(sw);
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		const sent = api.backups.items.setConfig.mutate.mock.calls[0]?.[0] as {
			config: { bindMounts: { source: string; enabled: boolean }[] };
		};
		expect(sent.config.bindMounts).toMatchObject([
			{ source: "/mnt/usb/photos", enabled: false },
		]);
	});

	it("another switch of the tab sends the bind mount as it is stored, and a bad one that is off cannot be switched on", async () => {
		const user = userEvent.setup();
		const binds = await open();
		await user.click(
			screen.getByRole("switch", { name: "Back up volume pgdata" }),
		);
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		const sent = api.backups.items.setConfig.mutate.mock.calls[0]?.[0] as {
			config: { bindMounts: { enabled: boolean }[] };
		};
		expect(sent.config.bindMounts[0]?.enabled).toBe(true);
		expect(binds).toBeTruthy();
	});

	it("the note of a switched-on folder while the compose file cannot be read", () => {
		const note = bindNote({ enabled: true, problem: UNREAD_COMPOSE });
		expect(note).toContain("not backed up: the saved compose file");
		expect(note).toMatch(/Switch it off, or repair the compose file\.$/);
	});

	it("the note of a switched-on folder while what was deployed cannot be read", () => {
		const note = bindNote({ enabled: true, problem: UNREAD_DEPLOYED });
		expect(note).toContain("not backed up: the deployed model");
		expect(note).toMatch(/Switch it off, or deploy the stack again\.$/);
	});

	it("the note of a bad bind mount that is off, and of a good one", () => {
		expect(bindNote({ ...gone, enabled: false })).toBe(
			"Not backed up: the folder does not exist on this host",
		);
		expect(
			bindNote({
				source: "x",
				enabled: true,
				problem: null,
				file: true,
			} as never),
		).toBe("Host file");
	});
});

describe("volumes without a name of their own", () => {
	const at = (name: string, path: string, more = {}) => ({
		name,
		enabled: true,
		nfs: false,
		mount: { service: "web", path },
		label: `immich-web-1 · ${path}`,
		...more,
	});
	const one = "a".repeat(64);
	const two = "b".repeat(64);
	const gone64 = "c".repeat(64);

	beforeEach(() => {
		api.backups.items.config.query.mockResolvedValue({
			kind: "stack",
			stack: "immich",
			volumes: [
				{ name: "pgdata", enabled: true, nfs: false },
				at(one, "/data"),
				at(two, "/data", { label: "immich-web-2 · /data" }),
				at(gone64, "/cache", { gone: true }),
			],
			projectDir: true,
			stopDuringBackup: false,
			bindMounts: [gone],
		});
	});

	it("are one row for each service and path, never the random name", async () => {
		await open();
		expect(screen.getByText("web · /data")).toBeTruthy();
		expect(
			screen.getByText("Unnamed volumes, one for each of 2 containers"),
		).toBeTruthy();
		expect(screen.getByText("2 of 3 are backed up.")).toBeTruthy();
		expect(
			screen.getByText(
				"Unnamed volume. The app has none at this path now, so it is not backed up. Switch it off, or deploy the app so that it has one there again.",
			),
		).toBeTruthy();
		expect(document.body.textContent).not.toMatch(/[0-9a-f]{64}/);
	});

	it("one switch turns off every volume at the place", async () => {
		const user = userEvent.setup();
		await open();
		await user.click(
			screen.getByRole("switch", { name: "Back up volume web · /data" }),
		);
		await waitFor(() =>
			expect(api.backups.items.setConfig.mutate).toHaveBeenCalled(),
		);
		const sent = api.backups.items.setConfig.mutate.mock.calls[0]?.[0];
		expect(
			sent.config.volumes.map((v: { enabled: boolean }) => v.enabled),
		).toEqual([true, false, false, true]);
	});
});

import type { ItemConfig, RestorePointView } from "@neo/shared";
import { bindKey } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { mockViewport } from "@/test/media";
import { item, NOW, point, summary } from "../test-fixtures";
import { RestoreSheet } from "./RestoreSheet";

// The list of backups is read again while a sheet is open (a window that gets the focus, a backup that ends). What the sheet
// shows and what it sends stay the backup it started with.

const api = vi.hoisted(() => ({
	host: { info: { query: vi.fn() } },
	features: { list: { query: vi.fn() } },
	jobs: { watch: { subscribe: vi.fn() } },
	backups: {
		items: {
			summary: { query: vi.fn() },
			points: { query: vi.fn() },
			config: { query: vi.fn() },
			changes: { query: vi.fn() },
			restore: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const stack = item({ id: "stack-s1", kind: "stack", name: "immich" });
const KEY = bindKey("/srv/media");
const CONFIG: ItemConfig = {
	kind: "stack",
	stack: "immich",
	volumes: [{ name: "pgdata", enabled: true, nfs: false }],
	projectDir: true,
	stopDuringBackup: false,
	bindMounts: [
		{ source: "/srv/media", enabled: true, problem: null, file: false },
	],
};
const chosen = point({
	pointId: "chosen01",
	at: NOW - 9 * 3_600_000,
	volumes: ["pgdata"],
	projectDir: true,
	binds: [KEY],
});
/** A safety copy of an update: it holds less. */
const newer = point({
	pointId: "newer002",
	at: NOW - 60_000,
	volumes: [],
	projectDir: false,
});

let client: QueryClient;
let listed: RestorePointView[];

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	listed = [chosen];
	api.host.info.query.mockResolvedValue({ timeZone: "UTC" });
	api.features.list.query.mockResolvedValue([]);
	api.jobs.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.backups.items.summary.query.mockResolvedValue(summary());
	api.backups.items.points.query.mockImplementation(async () => listed);
	api.backups.items.config.query.mockResolvedValue(CONFIG);
	api.backups.items.changes.query.mockResolvedValue({
		newestPointId: null,
		isNewest: true,
		sinceNewest: null,
		betweenPoints: null,
		disks: null,
		notes: [],
	});
	api.backups.items.restore.mutate.mockResolvedValue({ jobId: "job1" });
	client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
});

function open(initial: { pointId?: string } = {}) {
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<RestoreSheet item={stack} initial={initial} onClose={() => {}} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return userEvent.setup();
}

async function reload(points: RestorePointView[]) {
	listed = points;
	await client.invalidateQueries();
}

const radios = (name: string) =>
	screen
		.queryAllByRole("radio")
		.filter((r) => (r as HTMLInputElement).name === name) as HTMLInputElement[];
const checked = (name: string) =>
	radios(name)
		.filter((r) => r.checked)
		.map((r) => r.closest("label")?.textContent ?? "");
const next = (user: ReturnType<typeof userEvent.setup>) =>
	user.click(screen.getByRole("button", { name: "Next" }));

describe("a list of backups that is read again while the restore sheet is open", () => {
	it.each([
		["The whole stack", { kind: "whole" }],
		["Volume pgdata", { kind: "volume", name: "pgdata" }],
		["The project folder", { kind: "project-dir" }],
		["Bind mount /srv/media", { kind: "bind", key: KEY }],
	])(
		"keeps the backup: what is sent is what is checked (%s)",
		async (title, what) => {
			const user = open();
			await waitFor(() => expect(radios("bk-restore-point")).toHaveLength(1));
			await next(user);
			await user.click(
				await screen.findByRole("radio", { name: new RegExp(`^${title}`) }),
			);
			await reload([newer, chosen]);
			await waitFor(() => expect(checked("bk-restore-what")).toHaveLength(1));
			expect(checked("bk-restore-what")[0]).toContain(title);
			for (let step = 0; step < 3; step += 1) await next(user);
			await user.click(
				screen.getByRole("button", { name: "Restore as a copy" }),
			);
			await waitFor(() =>
				expect(api.backups.items.restore.mutate).toHaveBeenCalledWith({
					itemId: stack.id,
					pointId: "chosen01",
					what,
					where: "copy",
				}),
			);
		},
	);

	it("offers a newer backup without taking it", async () => {
		open();
		await waitFor(() => expect(radios("bk-restore-point")).toHaveLength(1));
		await reload([newer, chosen]);
		await waitFor(() => expect(radios("bk-restore-point")).toHaveLength(2));
		// newest first: the one that was there stays the chosen one
		expect(radios("bk-restore-point").map((r) => r.checked)).toEqual([
			false,
			true,
		]);
	});

	it.each([
		["opened with the newest", {}],
		["opened with a backup of the list", { pointId: "chosen01" }],
	])(
		"says that the chosen backup is gone and takes no other by itself (%s)",
		async (_how, initial) => {
			const user = open(initial);
			await waitFor(() => expect(radios("bk-restore-point")).toHaveLength(1));
			// on a later step too: the sheet goes back to the choice of the backup
			if (!("pointId" in initial)) await next(user);
			await reload([newer]);
			expect(
				await screen.findByText(
					"The backup you had chosen is not there any more",
				),
			).toBeTruthy();
			expect(checked("bk-restore-point")).toEqual([]);
			expect(
				screen
					.getByRole("button", { name: "Next" })
					.getAttribute("aria-disabled"),
			).toBe("true");
			// chosen again by the person, and from then on it is that one
			await user.click(radios("bk-restore-point")[0] as HTMLElement);
			expect(checked("bk-restore-point")).toHaveLength(1);
			expect(
				screen.queryByText("The backup you had chosen is not there any more"),
			).toBeNull();
		},
	);
});

import { DOCKER_OLD_COPY_FIRST, type DockerStoreView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { createJobWatch } from "@/test/job-watch";

const api = vi.hoisted(() => ({
	jobs: { watch: { subscribe: vi.fn() } },
	disk: {
		docker: {
			get: { query: vi.fn() },
			move: { mutate: vi.fn() },
			useSystem: { mutate: vi.fn() },
			removeCopy: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const { DockerStoreSection } = await import("./DockerStoreSection");
const { aboutText } = await import("./docker-store");

const GB = 1e9;
const VIEW: DockerStoreView = {
	place: "system",
	placeName: "System disk",
	held: null,
	diskGone: false,
	refused: null,
	bytes: 38 * GB,
	seconds: 700,
	places: [
		{
			place: "disk1",
			name: "Media",
			encrypted: false,
			freeBytes: 900 * GB,
			refused: null,
		},
	],
	copies: [],
	loss: null,
	jobId: null,
};
const MOVED: DockerStoreView = {
	...VIEW,
	place: "disk1",
	placeName: "Media",
	places: [
		{
			place: "system",
			name: "System disk",
			encrypted: false,
			freeBytes: 400 * GB,
			refused:
				"There is still an older copy of Docker's images there. Delete it first.",
		},
	],
	copies: [
		{
			place: "system",
			name: "System disk",
			path: "/var/lib/containerd.neo-old",
			bytes: 38 * GB,
		},
	],
};

const show = (view: DockerStoreView | null) => {
	api.disk.docker.get.query.mockResolvedValue(view);
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<DockerStoreSection />
			</ToastProvider>
		</QueryClientProvider>,
	);
};

describe("Docker's images on the disk page", () => {
	const watch = createJobWatch();
	beforeEach(() => {
		vi.clearAllMocks();
		api.jobs.watch.subscribe.mockImplementation(watch.subscribe);
	});

	it("shows nothing on a server with one disk, and nothing without Docker", async () => {
		for (const view of [{ ...VIEW, places: [] }, null]) {
			const { unmount } = show(view);
			await waitFor(() => expect(api.disk.docker.get.query).toHaveBeenCalled());
			expect(screen.queryByRole("region", { name: "Docker's images" })).toBe(
				null,
			);
			unmount();
			api.disk.docker.get.query.mockClear();
		}
	});

	it("says before the move that every app stops, for how long, and what a broken disk means", async () => {
		const user = userEvent.setup();
		const { container } = show(VIEW);
		await user.click(await screen.findByRole("button", { name: "Move…" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/Every app on this server is off/);
		expect(dialog.textContent).toMatch(/about 15 minutes/);
		expect(dialog.textContent).toMatch(/If that disk fails.*no app runs/);
		expect(dialog.textContent).toMatch(/Media is not encrypted/);
		expect(dialog.textContent).toMatch(
			/The old copy stays until you delete it/,
		);
		expect((await axe(container)).violations).toEqual([]);

		await user.click(within(dialog).getByRole("button", { name: "Move" }));
		expect(api.disk.docker.move.mutate).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("checkbox"));
		api.disk.docker.move.mutate.mockResolvedValue({ jobId: "j1" });
		await user.click(within(dialog).getByRole("button", { name: "Move" }));
		expect(api.disk.docker.move.mutate).toHaveBeenCalledWith({
			to: "disk1",
			stopApps: true,
		});
		await waitFor(() => expect(screen.queryByRole("dialog")).toBe(null));
	});

	it("says why a disk cannot be chosen, and offers no move there", async () => {
		const user = userEvent.setup();
		show(MOVED);
		await user.click(await screen.findByRole("button", { name: "Move…" }));
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/older copy of Docker's images there/);
		await user.click(within(dialog).getByRole("checkbox"));
		await user.click(within(dialog).getByRole("button", { name: "Move" }));
		expect(api.disk.docker.move.mutate).not.toHaveBeenCalled();
	});

	it("back on the system disk with the old copy still there: no move, the reason, and the button that ends it", async () => {
		show({
			...VIEW,
			copies: MOVED.copies,
			refused: DOCKER_OLD_COPY_FIRST,
		});
		const move = await screen.findByRole("button", { name: "Move…" });
		expect(move.getAttribute("aria-disabled")).toBe("true");
		expect(
			screen.getByRole("button", {
				name: "Delete the old copy on System disk",
			}),
		).toBeTruthy();
		expect(DOCKER_OLD_COPY_FIRST).toContain("Delete the old copy");
	});

	it("shows how far a move is, and offers no second one", async () => {
		show({ ...VIEW, jobId: "j1", held: "being moved" });
		expect(
			await screen.findByRole("progressbar", { name: "Moving" }),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Move…" })).toBe(null);
	});

	it("deletes the old copy only after asking, and names the folder", async () => {
		const user = userEvent.setup();
		show(MOVED);
		await user.click(
			await screen.findByRole("button", {
				name: "Delete the old copy on System disk",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain("/var/lib/containerd.neo-old");
		expect(api.disk.docker.removeCopy.mutate).not.toHaveBeenCalled();
		api.disk.docker.removeCopy.mutate.mockResolvedValue({ ok: true });
		await user.click(
			within(dialog).getByRole("button", { name: "Delete the old copy" }),
		);
		expect(api.disk.docker.removeCopy.mutate).toHaveBeenCalledWith({
			place: "system",
		});
	});

	it("without the disk: says why nothing runs, and what going back loses, by name", async () => {
		const user = userEvent.setup();
		show({
			...MOVED,
			held: "Media is not connected. Docker's images are on it, so Docker does not run",
			diskGone: true,
			copies: [],
			loss: { oldCopy: false, builtHere: ["app:dev"], byHand: ["scratch"] },
		});
		expect((await screen.findByRole("alert")).textContent).toMatch(
			/Media is not connected/,
		);
		await user.click(
			screen.getByRole("button", { name: "Use the system disk again…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/no images on the system disk/);
		expect(dialog.textContent).toMatch(/outside its volumes/);
		expect(dialog.textContent).toMatch(
			/Images built on this server, such as app:dev/,
		);
		expect(dialog.textContent).toMatch(/no stack: scratch/);
		expect(dialog.textContent).toMatch(
			/images can be newer than the ones your apps ran with.*may change an app's data/,
		);
		expect(dialog.textContent).toMatch(
			/volume without a name stays with the app of a stack/,
		);
		api.disk.docker.useSystem.mutate.mockResolvedValue({
			used: "empty",
			stacks: 2,
		});
		await user.click(
			within(dialog).getByRole("button", { name: "Use the system disk" }),
		);
		expect(api.disk.docker.useSystem.mutate).toHaveBeenCalled();
	});

	it("without the disk and with a copy that fits: that copy, and what came since is lost", async () => {
		const user = userEvent.setup();
		show({
			...MOVED,
			held: "Media is not connected",
			diskGone: true,
			loss: { oldCopy: true, builtHere: [], byHand: [] },
		});
		await user.click(
			await screen.findByRole("button", { name: "Use the system disk again…" }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toMatch(/The copy from before the move/);
		expect(dialog.textContent).toMatch(/since the move/);
		expect(dialog.textContent).not.toMatch(/can be newer|without a name/);
	});

	it("rounds a guess up", () => {
		expect([10, 700, 3300, 3700, 9000].map(aboutText)).toEqual([
			"about 5 minutes",
			"about 15 minutes",
			"about 55 minutes",
			"about 2 hours",
			"about 3 hours",
		]);
	});
});

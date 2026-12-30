import type { IsoImage, MachineDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { CdromDialog } from "@/features/machines/detail/CdromDialog";
import { DEBIAN, machine, WIN11 } from "@/features/machines/test-fixtures";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { mockViewport } from "@/test/media";
import { AddImageDialog } from "./AddImageDialog";
import { IsoLibraryPage } from "./IsoLibraryPage";

// The library with a second box: every image says where it is, what is done with it is done on that box, and "Add image" asks
// for the box.

const GIB = 1024 ** 3;

const image = (over: Partial<IsoImage>): IsoImage => ({
	name: "debian.iso",
	pool: "neo-iso",
	folder: null,
	sizeBytes: GIB,
	kind: "installer",
	addedAt: 1_700_000_000_000,
	usedBy: [],
	...over,
});

const IMAGES: IsoImage[] = [
	image({ name: "here.iso" }),
	image({ name: "there.iso", box: SECOND.id }),
	image({ name: "travels.iso", box: SECOND.id, copying: true }),
	image({ name: "broken.iso", box: SECOND.id, incomplete: true }),
];

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	isoList: vi.fn(),
	isoDelete: vi.fn(),
	download: vi.fn(),
	cdromSet: vi.fn(),
	features: vi.fn(),
	boxesList: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			cdrom: { set: { mutate: mocks.cdromSet } },
		},
		iso: {
			list: { query: mocks.isoList },
			delete: { mutate: mocks.isoDelete },
			download: { mutate: mocks.download },
			upload: {},
		},
		jobs: {
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		host: { info: { query: async () => ({ timeZone: "Europe/Berlin" }) } },
	},
}));

function show(node: ReactNode) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>{node}</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines/library"] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}

const rowOf = async (name: string) =>
	(await screen.findByRole("table")).querySelector("tbody") &&
	(screen.getByText(name).closest("tr") as HTMLElement);

beforeEach(() => {
	mockViewport(true);
	mocks.list
		.mockReset()
		.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11, box: SECOND.id }),
		]);
	mocks.isoList.mockReset().mockResolvedValue(IMAGES);
	mocks.isoDelete.mockReset().mockResolvedValue({ ok: true });
	mocks.download.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.cdromSet.mockReset().mockResolvedValue({ ok: true });
	mocks.features
		.mockReset()
		.mockResolvedValue(["machines", "settings", "machines.iso-url"]);
	mocks.boxesList.mockReset().mockResolvedValue([LOCAL, SECOND]);
});

describe("the disk image library with a second box", () => {
	it("asks for every box and says where each image is", async () => {
		show(<IsoLibraryPage />);

		await waitFor(async () =>
			expect(
				within((await rowOf("there.iso")) as HTMLElement).getByText(
					SECOND.name,
				),
			).toBeTruthy(),
		);
		expect(
			within((await rowOf("here.iso")) as HTMLElement).getByText(LOCAL.name),
		).toBeTruthy();
		expect(mocks.isoList).toHaveBeenCalledWith({ boxes: true });
	});

	it("names a box whose library cannot be read, and never counts it as empty", async () => {
		mocks.isoList.mockImplementation(async (input: { box?: string }) => {
			if (input.box === SECOND.id) throw new Error("virsh failed");
			return IMAGES.filter((i) => !i.box);
		});
		show(<IsoLibraryPage />);

		expect(
			await screen.findByText(
				`The library of ${SECOND.name} could not be read. Its images are not shown.`,
			),
		).toBeTruthy();
		expect(await screen.findByText("here.iso")).toBeTruthy();
		expect(screen.getByText(new RegExp(`^${LOCAL.name} \\d`))).toBeTruthy();
		expect(screen.queryByText(new RegExp(`^${SECOND.name} `))).toBeNull();
	});

	it("an image that is being copied has no actions, one whose copy broke off can only be deleted", async () => {
		show(<IsoLibraryPage />);

		const travelling = (await rowOf("travels.iso")) as HTMLElement;
		expect(within(travelling).getByText(/being copied/)).toBeTruthy();
		expect(within(travelling).queryByRole("button")).toBeNull();
		const broken = (await rowOf("broken.iso")) as HTMLElement;
		expect(within(broken).getByText(/copy did not finish/)).toBeTruthy();
		expect(within(broken).queryByRole("button", { name: "Attach" })).toBeNull();
		expect(
			within(broken).getByRole("button", { name: "More actions" }),
		).toBeTruthy();
	});

	it("deletes on the box of the image and says which one", async () => {
		const user = userEvent.setup();
		show(<IsoLibraryPage />);
		await waitFor(() =>
			expect(screen.getAllByText(SECOND.name)[0]).toBeTruthy(),
		);

		await user.click(
			within((await rowOf("there.iso")) as HTMLElement).getByRole("button", {
				name: "More actions",
			}),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		const dialog = await screen.findByRole("dialog", { name: /there\.iso/ });
		expect(within(dialog).getByText(/library of box-2/)).toBeTruthy();
		await user.click(
			within(dialog).getByRole("button", { name: "Delete image" }),
		);

		expect(mocks.isoDelete).toHaveBeenCalledWith({
			name: "there.iso",
			pool: "neo-iso",
			box: SECOND.id,
		});
	});

	it("attach offers only the machines of the image's box", async () => {
		const user = userEvent.setup();
		show(<IsoLibraryPage />);
		await waitFor(() =>
			expect(screen.getAllByText(SECOND.name)[0]).toBeTruthy(),
		);

		await user.click(
			within((await rowOf("there.iso")) as HTMLElement).getByRole("button", {
				name: "Attach",
			}),
		);

		const dialog = await screen.findByRole("dialog", { name: "Attach image" });
		expect(
			within(dialog)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual([WIN11.name]);
	});

	it("says that a box that is offline does not show its images", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL, { ...SECOND, link: "offline" }]);
		show(<IsoLibraryPage />);

		expect(await screen.findByText(/box-2 is offline/)).toBeTruthy();
	});

	it("Add image puts a download onto the box that was picked", async () => {
		const user = userEvent.setup();
		show(<AddImageDialog onClose={() => {}} />);
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Add to" }),
			SECOND.id,
		);
		await user.click(await screen.findByRole("tab", { name: "From URL" }));
		await user.type(
			screen.getByRole("textbox", { name: "Address" }),
			"https://example.com/a.iso",
		);
		await user.click(screen.getByRole("button", { name: "Download" }));

		expect(mocks.download).toHaveBeenCalledWith({
			url: "https://example.com/a.iso",
			name: "a.iso",
			allowLan: false,
			box: SECOND.id,
		});
	});

	it("the CD drive of a machine lists the images of its box only", async () => {
		const machineOnTwo = {
			name: WIN11.name,
			box: SECOND.id,
		} as MachineDetail;
		show(
			<CdromDialog
				machine={machineOnTwo}
				cdrom={
					{ target: "sda", image: null } as MachineDetail["cdroms"][number]
				}
				onClose={() => {}}
			/>,
		);

		await waitFor(() =>
			expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
				"Eject (empty drive)",
				"there.iso",
			]),
		);
	});

	it("a disk image that is in the drive stays the choice, and is ejected only when the owner picks that", async () => {
		mocks.isoList.mockResolvedValue([
			image({ name: "debian.iso", kind: "installer" }),
			image({ name: "memstick.img", kind: "disk-image" }),
			image({ name: "other.img", kind: "disk-image" }),
		]);
		const onClose = vi.fn();
		show(
			<CdromDialog
				machine={{ name: WIN11.name, box: "local" } as MachineDetail}
				cdrom={
					{
						target: "sda",
						image: { pool: "neo-iso", volume: "memstick.img" },
					} as MachineDetail["cdroms"][number]
				}
				onClose={onClose}
			/>,
		);
		await waitFor(() =>
			expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
				"Eject (empty drive)",
				"memstick.img",
				"debian.iso",
			]),
		);
		const user = userEvent.setup();
		const select = screen.getByRole<HTMLSelectElement>("combobox", {
			name: "Image",
		});
		expect(select.selectedOptions[0]?.textContent).toBe("memstick.img");
		await user.click(screen.getByRole("button", { name: "Insert" }));
		expect(mocks.cdromSet).not.toHaveBeenCalled();
		expect(onClose).toHaveBeenCalledTimes(1);

		await user.selectOptions(select, "Eject (empty drive)");
		await user.click(screen.getByRole("button", { name: "Eject" }));
		await waitFor(() =>
			expect(mocks.cdromSet).toHaveBeenCalledWith(
				expect.objectContaining({ target: "sda", image: null }),
			),
		);
	});
});

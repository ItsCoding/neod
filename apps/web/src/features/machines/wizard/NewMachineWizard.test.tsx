import type { JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	CAPACITY,
	DEBIAN,
	ISO_IMAGES,
	machine,
	SEED_MACHINES,
} from "@/features/machines/test-fixtures";
import {
	NewMachineWizard,
	validateNewMachineSearch,
} from "@/features/machines/wizard/NewMachineWizard";
import { type AppHost, AppHostContext } from "@/features/native/app-host";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	watch: vi.fn(),
	capacity: vi.fn(),
	places: vi.fn(),
	isoList: vi.fn(),
	create: vi.fn(),
	jobWatch: vi.fn(),
	statsLive: vi.fn(),
	features: vi.fn(),
	boxesList: vi.fn(),
	boxesWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: mocks.watch },
			capacity: { query: mocks.capacity },
			places: { query: mocks.places },
			create: { mutate: mocks.create },
			statsLive: { subscribe: mocks.statsLive },
		},
		iso: { list: { query: mocks.isoList } },
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: mocks.boxesWatch },
		},
		jobs: { watch: { subscribe: mocks.jobWatch } },
	},
}));

type Observer = {
	onData: (value: unknown) => void;
	onError?: (e: unknown) => void;
};
let jobObserver: Observer | undefined;

const JOB_ID = "abcdefghijkl";

const SYSTEM = {
	place: "system",
	name: "System disk",
	ready: true,
	totalBytes: 900e9,
	freeBytes: 500e9,
};
const FILMS = { ...SYSTEM, place: "disk1", name: "Films", freeBytes: 600e9 };

function job(state: JobView["state"], steps: JobView["steps"]): JobView {
	return {
		id: JOB_ID,
		kind: "machine.create",
		state,
		progress: null,
		message: "",
		steps,
		target: "debian-01",
		createdAt: 1,
		updatedAt: 2,
		result: null,
	};
}

/** An app frame around the wizard, as a window of the native shell gives it. */
const WINDOW_HOST: AppHost = {
	kind: "window",
	app: "machines",
	wide: true,
	visible: true,
	setImmersive: () => {},
	setBadge: () => {},
	back: () => {},
};

/**
 * Renders the wizard at `path` inside a root with a detail placeholder, so navigation after creation is visible. `host`
 * puts it inside an app frame, as the native shell does.
 */
function renderWizard(path: string, host: AppHost | null = null) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<Outlet />
				</main>
			</ToastProvider>
		),
	});
	const newRoute = createRoute({
		getParentRoute: () => root,
		path: "/machines/new",
		validateSearch: validateNewMachineSearch,
		component: function NewRoute() {
			return <NewMachineWizard search={newRoute.useSearch()} />;
		},
	});
	const detailRoute = createRoute({
		getParentRoute: () => root,
		path: "/machines/$name/$tab",
		component: () => <p>Machine detail page</p>,
	});
	const listRoute = createRoute({
		getParentRoute: () => root,
		path: "/machines",
		component: () => <p>Machines list page</p>,
	});
	const router = createRouter({
		routeTree: root.addChildren([newRoute, detailRoute, listRoute]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	render(
		<AppHostContext.Provider value={host}>
			<QueryClientProvider client={queryClient}>
				<RouterProvider router={router} />
			</QueryClientProvider>
		</AppHostContext.Provider>,
	);
	return router;
}

/** Clicks Next `times` times, waiting for each step to render. */
async function next(times: number) {
	const user = userEvent.setup();
	for (let i = 0; i < times; i += 1) {
		await user.click(await screen.findByRole("button", { name: "Next" }));
	}
	return user;
}

beforeEach(() => {
	jobObserver = undefined;
	mocks.list.mockReset().mockResolvedValue(SEED_MACHINES);
	mocks.watch.mockReset().mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.capacity.mockReset().mockResolvedValue(CAPACITY);
	mocks.places.mockReset().mockResolvedValue([SYSTEM]);
	mocks.isoList.mockReset().mockResolvedValue(ISO_IMAGES);
	mocks.features.mockReset().mockResolvedValue(["machines"]);
	mocks.boxesList.mockReset().mockResolvedValue([]);
	mocks.boxesWatch
		.mockReset()
		.mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.create.mockReset().mockResolvedValue({ jobId: JOB_ID });
	mocks.statsLive
		.mockReset()
		.mockImplementation(() => ({ unsubscribe: () => {} }));
	mocks.jobWatch
		.mockReset()
		.mockImplementation((_input: unknown, next: Observer) => {
			jobObserver = next;
			return { unsubscribe: () => {} };
		});
	mockViewport(true);
});

describe("NewMachineWizard", () => {
	it("iso path builds the expected CreateMachineInput", async () => {
		renderWizard("/machines/new");
		const user = await next(5);
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({
				opId: expect.any(String),
				name: "debian-01",
				preset: "linux",
				source: {
					kind: "iso",
					image: { pool: "neo-iso", volume: "debian-13.1.0-amd64-netinst.iso" },
				},
				vcpus: 2,
				memoryMiB: 4096,
				diskGiB: 40,
				diskBus: "virtio",
				network: { kind: "bridge", bridge: "br0" },
				startAfter: true,
			}),
		);
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("mac");
	});

	it("asks for the place only with a data disk, checks the room there, and sends it", async () => {
		mocks.places.mockResolvedValue([
			SYSTEM,
			FILMS,
			{ ...FILMS, place: "disk2", name: "Games", freeBytes: 1e9 },
			{ ...FILMS, place: "disk3", name: "Away", ready: false },
		]);
		renderWizard("/machines/new");
		const user = await next(3);
		const place = await screen.findByRole("combobox", { name: "Place" });
		expect(
			within(place).getByRole<HTMLOptionElement>("option", {
				name: "Away · not connected",
			}).disabled,
		).toBe(true);
		await user.selectOptions(place, "disk2");
		expect(
			screen.getByText(/Not enough space: .* free on Games\./),
		).toBeTruthy();
		await user.selectOptions(place, "disk1");
		expect(screen.getByText(/^Films has 600 GB free/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		expect(await screen.findByText(/qcow2 thin · Films$/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ place: "disk1" });
	});

	it("with the system disk alone nothing is asked and no place is sent", async () => {
		renderWizard("/machines/new");
		const user = await next(3);
		await screen.findByRole("slider", { name: "Disk size" });
		expect(screen.queryByRole("combobox", { name: "Place" })).toBeNull();
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("place");
	});

	it("the sliders and the texts next to them read in the same decimal units, and the values sent stay GiB and MiB", async () => {
		renderWizard("/machines/new");
		let user = await next(2);
		const memory = screen.getByRole("slider", { name: "Memory in gigabytes" });
		expect(memory.getAttribute("aria-valuetext")).toBe("4.3 GB");
		expect(screen.getByText(/Fits\./).parentElement?.textContent).toContain(
			"4.3 GB of the",
		);
		user = await next(1);
		const disk = screen.getByRole("slider", { name: "Disk size" });
		expect(disk.getAttribute("aria-valuetext")).toBe("43 GB");
		await user.click(await screen.findByRole("button", { name: "Next" }));
		await user.click(await screen.findByRole("button", { name: "Next" }));
		expect(await screen.findByText(/^43 GB virtio/)).toBeTruthy();
		expect(screen.getByText(/^43 GB of/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({ memoryMiB: 4096, diskGiB: 40 }),
		);
	});

	it("the fit sentence and the review show memory as the slider reads it (16 GiB is 17.2 GB everywhere)", async () => {
		mocks.capacity.mockResolvedValue({
			...CAPACITY,
			memoryMiB: 65536,
			assignedMemoryMiB: 0,
		});
		renderWizard("/machines/new");
		await next(2);
		const memory = screen.getByRole("slider", { name: "Memory in gigabytes" });
		fireEvent.change(memory, { target: { value: "16" } });
		expect(memory.getAttribute("aria-valuetext")).toBe("17.2 GB");
		expect(screen.getByText(/Fits\./).parentElement?.textContent).toContain(
			"17.2 GB of the",
		);
		await next(3);
		expect(await screen.findByText(/17\.2 GB RAM/)).toBeTruthy();
		expect(screen.queryByText(/\b17 GB RAM/)).toBeNull();
	});

	it("Windows 11 is not offered on an aarch64 host", async () => {
		mocks.capacity.mockResolvedValue({
			...CAPACITY,
			arch: "aarch64",
			accel: "tcg",
			presets: ["linux", "other"],
		});
		renderWizard("/machines/new");
		await next(1);
		expect(screen.queryByRole("radio", { name: /Windows 11/ })).toBeNull();
		expect(screen.getByRole("radio", { name: /Linux/ })).toBeTruthy();
	});

	it("without br0 NAT is selected and bridged explains why", async () => {
		mocks.capacity.mockResolvedValue({ ...CAPACITY, bridges: [] });
		renderWizard("/machines/new");
		await next(4);
		expect(
			(screen.getByRole("radio", { name: /NAT/ }) as HTMLInputElement).checked,
		).toBe(true);
		expect(screen.getByText(/Bridged LAN \(br0\) is not set up/)).toBeTruthy();
	});

	it("clone hides the guest OS choice and copies vCPU and memory", async () => {
		renderWizard(`/machines/new?source=clone&clone=${DEBIAN.name}`);
		await screen.findByRole("button", { name: "Next" });
		expect(screen.queryByText("Guest OS")).toBeNull();
		await next(1);
		const vcpus = (await screen.findByRole("slider", {
			name: "Virtual CPUs",
		})) as HTMLInputElement;
		const memory = screen.getByRole("slider", {
			name: "Memory in gigabytes",
		}) as HTMLInputElement;
		expect(vcpus.value).toBe(String(DEBIAN.vcpus));
		expect(memory.value).toBe(String(DEBIAN.memoryMiB / 1024));
	});

	it("progress follows the job steps and navigates on success", async () => {
		const router = renderWizard("/machines/new");
		const user = await next(5);
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(jobObserver).toBeDefined());

		await act(async () => {
			jobObserver?.onData(
				job("running", [
					{ label: "Creating the disk", state: "done" },
					{ label: "Defining the machine", state: "running" },
				]),
			);
		});
		expect(await screen.findByText("Defining the machine")).toBeTruthy();

		await act(async () => {
			jobObserver?.onData(job("succeeded", []));
		});
		await screen.findByText("Machine detail page");
		expect(router.state.location.pathname).toBe("/machines/debian-01/console");
	});

	it("shows how far a long step is, such as the copy of an image", async () => {
		renderWizard("/machines/new");
		const user = await next(5);
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(jobObserver).toBeDefined());

		await act(async () => {
			jobObserver?.onData({
				...job("running", [
					{ label: "Copy the image to box-2", state: "running" },
					{ label: "Creating the disk", state: "pending" },
				]),
				progress: 40,
				message: "Copying debian.iso: 2.4 GB of 6 GB",
			});
		});
		expect(
			await screen.findByText("Copying debian.iso: 2.4 GB of 6 GB"),
		).toBeTruthy();
		expect(
			screen
				.getByRole("progressbar", { name: "Creating the machine" })
				.getAttribute("aria-valuenow"),
		).toBe("20");
	});

	it("a CONFLICT for the name returns to the Hardware step with the message", async () => {
		mocks.create.mockRejectedValue(
			trpcError("A machine called debian-01 already exists.", "CONFLICT"),
		);
		renderWizard("/machines/new");
		const user = await next(5);
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		expect(
			await screen.findByText("A machine called debian-01 already exists."),
		).toBeTruthy();
		const steps = document.querySelector(".dlg-steps") as HTMLElement;
		expect(
			within(steps)
				.getByText(/Hardware/)
				.closest(".st")
				?.getAttribute("aria-current"),
		).toBe("step");
		expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
			"debian-01",
		);
	});

	it("has no accessibility violations on the first step", async () => {
		renderWizard("/machines/new");
		await screen.findByRole("button", { name: "Next" });
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("NewMachineWizard on a phone", () => {
	it("wizard is a full-screen sheet below 720 px", async () => {
		mockViewport(false);
		renderWizard("/machines/new");
		const sheet = await screen.findByRole("region", { name: "New machine" });
		// a full-screen layer with its own header, a scrolling body and a pinned footer
		expect(sheet.getAttribute("data-phone")).toBe("full");
		const header = sheet.querySelector(".dlg-h");
		expect(header?.textContent).toContain("New machine");
		expect(
			within(sheet as HTMLElement).getByRole("link", { name: "Close" }),
		).toBeTruthy();
		expect(sheet.querySelector(".dlg-b")).toBeTruthy();
		expect(sheet.querySelector(".dlg-f")).toBeTruthy();
		// the page header with its breadcrumb is not drawn behind the sheet
		expect(
			screen.queryByRole("navigation", { name: /breadcrumb/i }),
		).toBeNull();
	});

	it("on a desktop it stays a card on the page with the breadcrumb", async () => {
		mockViewport(true);
		renderWizard("/machines/new");
		const card = await screen.findByRole("region", { name: "New machine" });
		expect(card.getAttribute("data-phone")).toBeNull();
		expect(card.querySelector(".dlg-h")).toBeNull();
	});
});

describe("NewMachineWizard in the native shell", () => {
	it("leaves the title to the title bar: no page header, breadcrumb or sheet header", async () => {
		renderWizard("/machines/new", WINDOW_HOST);
		const card = await screen.findByRole("region", { name: "New machine" });
		expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
		expect(
			screen.queryByRole("navigation", { name: /breadcrumb/i }),
		).toBeNull();
		expect(card.querySelector(".dlg-h")).toBeNull();
	});

	it("keeps the card layout in a narrow frame instead of a full-screen sheet", async () => {
		renderWizard("/machines/new", {
			...WINDOW_HOST,
			kind: "phone",
			wide: false,
		});
		const card = await screen.findByRole("region", { name: "New machine" });
		expect(card.getAttribute("data-phone")).toBeNull();
		expect(card.querySelector(".dlg-h")).toBeNull();
	});

	it("Cancel replaces the screen with the list", async () => {
		const user = userEvent.setup();
		const router = renderWizard("/machines/new", WINDOW_HOST);
		const replace = vi.spyOn(router.history, "replace");
		const push = vi.spyOn(router.history, "push");
		await user.click(await screen.findByRole("link", { name: "Cancel" }));
		await screen.findByText("Machines list page");
		expect(replace).toHaveBeenCalledWith("/machines");
		expect(push).not.toHaveBeenCalled();
	});

	it("replaces the screen with the new machine when it has been created", async () => {
		const router = renderWizard("/machines/new", WINDOW_HOST);
		const replace = vi.spyOn(router.history, "replace");
		const push = vi.spyOn(router.history, "push");
		const user = await next(5);
		await user.click(screen.getByRole("button", { name: "Create machine" }));
		await waitFor(() => expect(jobObserver).toBeDefined());
		await act(async () => {
			jobObserver?.onData(job("succeeded", []));
		});
		await screen.findByText("Machine detail page");
		expect(router.state.location.pathname).toBe("/machines/debian-01/console");
		expect(replace).toHaveBeenCalledWith("/machines/debian-01/console");
		expect(push).not.toHaveBeenCalled();
	});
});

describe("NewMachineWizard with a second box", () => {
	const SMALL = { ...CAPACITY, memoryMiB: 32768, assignedMemoryMiB: 31000 };

	beforeEach(() => {
		mocks.features.mockResolvedValue(["machines", "settings"]);
		mocks.boxesList.mockResolvedValue([LOCAL, SECOND]);
		mocks.capacity.mockImplementation(async (input?: { box?: string }) =>
			input?.box === SECOND.id ? SMALL : CAPACITY,
		);
	});

	it("asks where, after the disk, and shows what each box has free", async () => {
		renderWizard("/machines/new");
		await screen.findByText("Where");
		await next(4);
		const group = await screen.findByRole("radiogroup", { name: "Box" });
		const here = within(group).getByRole("radio", { name: /neo-host/ });
		expect((here as HTMLInputElement).checked).toBe(true);
		expect(within(group).getAllByText("Free memory")).toHaveLength(2);
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(1),
		);
	});

	it("says too small with the reason, and holds Next back until a box that fits is picked", async () => {
		renderWizard("/machines/new");
		const user = await next(4);
		const group = await screen.findByRole("radiogroup", { name: "Box" });
		await waitFor(() =>
			expect(within(group).getByText(/Too small\./)).toBeTruthy(),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		const nextButton = screen.getByRole("button", { name: "Next" });
		expect(nextButton.getAttribute("aria-disabled")).toBe("true");
		const reasonId = nextButton.getAttribute("aria-describedby") ?? "";
		expect(document.getElementById(reasonId)?.textContent).toMatch(/box-2/);
		await user.click(within(group).getByRole("radio", { name: /neo-host/ }));
		expect(
			screen
				.getByRole("button", { name: "Next" })
				.getAttribute("aria-disabled"),
		).not.toBe("true");
	});

	it("sends the box when it is not this one, and nothing when it is", async () => {
		mocks.capacity.mockResolvedValue(CAPACITY);
		renderWizard("/machines/new");
		const user = await next(4);
		const group = await screen.findByRole("radiogroup", { name: "Box" });
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		await user.click(
			await screen.findByRole("button", { name: "Create machine" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ box: SECOND.id });
	});

	it("a data disk that was chosen before another box is not sent there", async () => {
		mocks.capacity.mockResolvedValue(CAPACITY);
		mocks.places.mockResolvedValue([SYSTEM, FILMS]);
		renderWizard("/machines/new");
		let user = await next(3);
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Place" }),
			"disk1",
		);
		user = await next(1);
		const group = await screen.findByRole("radiogroup", { name: "Box" });
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		await user.click(
			await screen.findByRole("button", { name: "Create machine" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ box: SECOND.id });
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("place");
	});

	it("does not send a box for this box", async () => {
		renderWizard("/machines/new");
		await next(4);
		const user = await next(2);
		await user.click(
			await screen.findByRole("button", { name: "Create machine" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0]).not.toHaveProperty("box");
	});

	it("has no Where step for a clone (it is made on the box of its source)", async () => {
		renderWizard(`/machines/new?source=clone&clone=${DEBIAN.name}`);
		await screen.findByRole("button", { name: "Next" });
		expect(screen.queryByText("Where")).toBeNull();
	});

	it("has no Where step while there is one box", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL]);
		renderWizard("/machines/new");
		await screen.findByRole("button", { name: "Next" });
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(screen.queryByText("Where")).toBeNull();
	});

	it("has no accessibility violations on the Where step", async () => {
		renderWizard("/machines/new");
		await next(4);
		await screen.findByRole("radiogroup", { name: "Box" });
		await waitFor(() =>
			expect(screen.getAllByText(/Fits\.|Too small\./).length).toBe(2),
		);
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("NewMachineWizard with a second box: what it cannot know (fix round 1)", () => {
	const ROOMY = { ...CAPACITY, memoryMiB: 65536, assignedMemoryMiB: 1024 };
	const THIRD = { ...SECOND, id: "box-00000b03", name: "box-3" };

	function pushBoxes(list: unknown[]) {
		const [, handlers] = mocks.boxesWatch.mock.calls[0] as [
			unknown,
			{ onData: (list: unknown[]) => void },
		];
		act(() => handlers.onData(list));
	}

	beforeEach(() => {
		mocks.features.mockResolvedValue(["machines", "settings"]);
		mocks.boxesList.mockResolvedValue([LOCAL, SECOND]);
		mocks.capacity.mockImplementation(async (input?: { box?: string }) =>
			input?.box === SECOND.id ? ROOMY : CAPACITY,
		);
	});

	const where = async () => {
		const user = await next(4);
		const group = await screen.findByRole("radiogroup", { name: "Box" });
		return { user, group };
	};

	it("while box 2's library is being read it does not say 'Fits.', and cannot be picked", async () => {
		mocks.isoList.mockImplementation(async (input?: { box?: string }) =>
			input?.box === SECOND.id ? new Promise(() => {}) : ISO_IMAGES,
		);
		renderWizard("/machines/new");
		const { group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(1),
		);
		expect(within(group).getByText("Reading.")).toBeTruthy();
		expect(
			(within(group).getByRole("radio", { name: /box-2/ }) as HTMLInputElement)
				.disabled,
		).toBe(true);
	});

	it("when box 2's library cannot be read it says so, and does not fit", async () => {
		mocks.isoList.mockImplementation(async (input?: { box?: string }) => {
			if (input?.box === SECOND.id) throw new Error("library unreadable");
			return ISO_IMAGES;
		});
		renderWizard("/machines/new");
		const { group } = await where();
		expect(await within(group).findByText("Not read.")).toBeTruthy();
		expect(within(group).getAllByText(/Fits\./)).toHaveLength(1);
	});

	it("says the image is copied first when only this server has it, and sends where it is", async () => {
		mocks.isoList.mockImplementation(async (input?: { box?: string }) =>
			input?.box === SECOND.id ? [] : ISO_IMAGES,
		);
		renderWizard("/machines/new");
		const { user, group } = await where();
		expect(
			await within(group).findByText(
				/debian-13\.1\.0-amd64-netinst\.iso is copied from neo-host first/,
			),
		).toBeTruthy();
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		await user.click(
			await screen.findByRole("button", { name: "Create machine" }),
		);
		await waitFor(() => expect(mocks.create).toHaveBeenCalledTimes(1));
		expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({
			box: SECOND.id,
			source: {
				kind: "iso",
				image: { pool: "neo-iso", volume: "debian-13.1.0-amd64-netinst.iso" },
				from: "local",
			},
		});
	});

	it("says 'No image.' when no box has the image, and Next waits", async () => {
		mocks.isoList.mockImplementation(async (input?: { box?: string }) =>
			input?.box === SECOND.id ? [] : ISO_IMAGES,
		);
		renderWizard("/machines/new?image=gone.iso");
		const { user, group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText("No image.")).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		expect(
			screen
				.getByRole("button", { name: "Next" })
				.getAttribute("aria-disabled"),
		).toBe("true");
	});

	it("offers the images of every box, names where each one is, and leaves out a half copy", async () => {
		const there = { ...ISO_IMAGES[1], name: "there.iso", box: SECOND.id };
		const half = {
			...ISO_IMAGES[1],
			name: "half.iso",
			box: SECOND.id,
			incomplete: true,
		};
		mocks.isoList.mockResolvedValue([...ISO_IMAGES, there, half]);
		renderWizard("/machines/new");
		const select = await screen.findByRole("combobox", {
			name: "Installation image",
		});
		await waitFor(() =>
			expect(
				within(select)
					.getAllByRole("option")
					.map((o) => o.textContent),
			).toEqual([
				"Win11_24H2_English_x64.iso · neo-host",
				"debian-13.1.0-amd64-netinst.iso · neo-host",
				"there.iso · box-2",
			]),
		);
	});

	it("says when two boxes hold different files under one name", async () => {
		const other = { ...ISO_IMAGES[1], box: SECOND.id, sizeBytes: 12345 };
		const same = { ...ISO_IMAGES[0], box: SECOND.id };
		mocks.isoList.mockResolvedValue([...ISO_IMAGES, other, same]);
		renderWizard("/machines/new");
		const select = await screen.findByRole("combobox", {
			name: "Installation image",
		});
		await waitFor(() =>
			expect(
				within(select)
					.getAllByRole("option")
					.map((o) => o.textContent),
			).toEqual([
				"Win11_24H2_English_x64.iso · neo-host, box-2",
				"debian-13.1.0-amd64-netinst.iso · neo-host, box-2 · different files",
			]),
		);
	});

	it("holds Next when the picked box is removed while the wizard is open", async () => {
		renderWizard("/machines/new");
		const { user, group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		pushBoxes([LOCAL, THIRD]);
		await waitFor(() => {
			const button = screen.getByRole("button", { name: "Next" });
			expect(button.getAttribute("aria-disabled")).toBe("true");
			expect(
				document.getElementById(button.getAttribute("aria-describedby") ?? "")
					?.textContent,
			).toMatch(/not there any more/);
		});
	});

	it("when the only other box is removed after it was picked, the wizard keeps its steps, never falls back to this box on its own, and says why Next waits", async () => {
		renderWizard("/machines/new");
		const { user, group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		pushBoxes([LOCAL]);
		await waitFor(() => {
			const button = screen.getByRole("button", { name: "Next" });
			expect(button.getAttribute("aria-disabled")).toBe("true");
			expect(
				document.getElementById(button.getAttribute("aria-describedby") ?? "")
					?.textContent,
			).toMatch(/not there any more\. Pick another box first/);
		});
		// still on Where, with this box to pick; nothing was made
		const left = screen.getByRole("radiogroup", { name: "Box" });
		expect(within(left).getAllByRole("radio")).toHaveLength(1);
		expect(mocks.create).not.toHaveBeenCalled();
		await user.click(within(left).getByRole("radio", { name: /neo-host/ }));
		expect(
			screen
				.getByRole("button", { name: "Next" })
				.getAttribute("aria-disabled"),
		).not.toBe("true");
	});

	it("holds Create on Review when the picked box is removed, and says so", async () => {
		renderWizard("/machines/new");
		const { user, group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		await screen.findByRole("button", { name: "Create machine" });
		pushBoxes([LOCAL]);
		await waitFor(() => {
			const held = screen.getByRole("button", { name: "Create machine" });
			expect(held.getAttribute("aria-disabled")).toBe("true");
			expect(
				document.getElementById(held.getAttribute("aria-describedby") ?? "")
					?.textContent,
			).toMatch(/not there any more\. Go back to Where/);
		});
		expect(screen.getByText("Create machine")).toBeTruthy();
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("Try again after a failed Create says why it waits when the box went away meanwhile, instead of doing nothing", async () => {
		mocks.create.mockRejectedValue(new Error("The box did not answer."));
		renderWizard("/machines/new");
		const { user, group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		await user.click(
			await screen.findByRole("button", { name: "Create machine" }),
		);
		const retry = await screen.findByRole("button", { name: "Try again" });
		expect(retry.getAttribute("aria-disabled")).not.toBe("true");
		pushBoxes([LOCAL, { ...SECOND, link: "offline" }]);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Try again" })
					.getAttribute("aria-disabled"),
			).toBe("true"),
		);
		const held = screen.getByRole("button", { name: "Try again" });
		expect(
			document.getElementById(held.getAttribute("aria-describedby") ?? "")
				?.textContent,
		).toMatch(/box-2 is offline\./);
		// the banner itself says it, not only the tooltip
		expect(
			screen.getByText(/The box did not answer\. .*box-2 is offline\./),
		).toBeTruthy();
		await user.click(held);
		expect(mocks.create).toHaveBeenCalledTimes(1);
	});

	it("shows the verdict of the pick on Review, and holds Create when the box goes offline after Where", async () => {
		renderWizard("/machines/new");
		const { user, group } = await where();
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits\./)).toHaveLength(2),
		);
		await user.click(within(group).getByRole("radio", { name: /box-2/ }));
		await user.click(screen.getByRole("button", { name: "Next" }));
		await next(1);
		const create = await screen.findByRole("button", {
			name: "Create machine",
		});
		expect(screen.getByText("Room on the box")).toBeTruthy();
		expect(
			screen.getByText(/Fits\. .*of memory and .*of disk stay free/),
		).toBeTruthy();
		expect(create.getAttribute("aria-disabled")).not.toBe("true");
		pushBoxes([LOCAL, { ...SECOND, link: "offline" }]);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Create machine" })
					.getAttribute("aria-disabled"),
			).toBe("true"),
		);
		const held = screen.getByRole("button", { name: "Create machine" });
		expect(
			document.getElementById(held.getAttribute("aria-describedby") ?? "")
				?.textContent,
		).toMatch(/box-2 is offline\./);
		await user.click(held);
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("a clone of a machine on an offline box 2 waits and says so, instead of judging by this box's room", async () => {
		mocks.boxesList.mockResolvedValue([
			LOCAL,
			{ ...SECOND, link: "offline", since: Date.now() - 36e5 },
		]);
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({
				...WIN11_ON_TWO,
				box: SECOND.id,
				offline: true,
				state: "stopped",
			}),
		]);
		renderWizard(`/machines/new?source=clone&clone=${WIN11_ON_TWO.name}`);
		await screen.findByRole("button", { name: "Next" });
		await screen.findByRole("button", { name: "Next" });
		await next(1);
		await waitFor(() => {
			const button = screen.getByRole("button", { name: "Next" });
			expect(button.getAttribute("aria-disabled")).toBe("true");
			expect(
				document.getElementById(button.getAttribute("aria-describedby") ?? "")
					?.textContent,
			).toBe("box-2 is offline.");
		});
	});

	it("a clone whose source went away with its removed box is held with the reason, not made on this box", async () => {
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11_ON_TWO, box: SECOND.id, state: "stopped" }),
		]);
		renderWizard(`/machines/new?source=clone&clone=${WIN11_ON_TWO.name}`);
		await screen.findByRole("button", { name: "Next" });
		await next(1);
		const [, machinesWatch] = mocks.watch.mock.calls[0] as [
			unknown,
			{ onData: (event: unknown) => void },
		];
		pushBoxes([LOCAL]);
		act(() =>
			machinesWatch.onData({
				kind: "snapshot",
				machines: [machine({ ...DEBIAN, box: "local" })],
			}),
		);
		await waitFor(() => {
			const button = screen.getByRole("button", { name: "Next" });
			expect(button.getAttribute("aria-disabled")).toBe("true");
			expect(
				document.getElementById(button.getAttribute("aria-describedby") ?? "")
					?.textContent,
			).toMatch(/machine to clone is not there any more/);
		});
		await userEvent.setup().click(screen.getByRole("button", { name: "Next" }));
		expect(mocks.create).not.toHaveBeenCalled();
	});

	it("waits for the boxes before it shows a step, so the steps do not change under the owner's feet", async () => {
		mocks.boxesList.mockImplementation(() => new Promise(() => {}));
		renderWizard("/machines/new");
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(screen.queryByRole("button", { name: "Next" })).toBeNull();
	});

	it("has no Where step for a clone, now that the boxes are known first", async () => {
		renderWizard(`/machines/new?source=clone&clone=${DEBIAN.name}`);
		await screen.findByRole("button", { name: "Next" });
		await waitFor(() => expect(mocks.boxesList).toHaveBeenCalled());
		expect(screen.queryByText("Where")).toBeNull();
	});

	it("a wizard that was a clone of a machine on box 2 does not carry box 2 to the Where step of an ISO", async () => {
		const user = userEvent.setup();
		mocks.list.mockResolvedValue([
			machine({ ...DEBIAN, box: "local" }),
			machine({ ...WIN11_ON_TWO, box: SECOND.id, state: "stopped" }),
		]);
		renderWizard(`/machines/new?source=clone&clone=${WIN11_ON_TWO.name}`);
		await screen.findByRole("button", { name: "Next" });
		await user.click(
			screen.getByRole("radio", { name: /Install from an ISO/ }),
		);
		await next(4);
		const group = await screen.findByRole("radiogroup", { name: "Box" });
		await waitFor(() =>
			expect(within(group).getAllByText(/Fits/)).toHaveLength(2),
		);
		expect(
			(
				within(group).getByRole("radio", {
					name: /neo-host/,
				}) as HTMLInputElement
			).checked,
		).toBe(true);
		expect(
			(within(group).getByRole("radio", { name: /box-2/ }) as HTMLInputElement)
				.checked,
		).toBe(false);
	});
});

const WIN11_ON_TWO = { ...DEBIAN, name: "win11-on-two", title: null };

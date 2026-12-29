import type { IsoImage, JobView } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	Outlet,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import {
	CAPACITY,
	DEBIAN,
	ISO_IMAGES,
	machine,
	WIN11,
} from "@/features/machines/test-fixtures";
import {
	NewMachineWizard,
	validateNewMachineSearch,
} from "@/features/machines/wizard/NewMachineWizard";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";

// The wizard for a ready system and for an image: the download on the way, the user of the first start, the identity of a copy.

const GIB = 1024 ** 3;
const PASSWORD = "correct horse";
const KEY = `ssh-ed25519 ${btoa(`\0\0\0\x0bssh-ed25519\0\0\0 ${"k".repeat(32)}`)}`;
const BUILD = "debian-13-generic-amd64-20261220.qcow2";
const image = (over: Partial<IsoImage>): IsoImage => ({
	name: BUILD,
	pool: "neo-iso",
	folder: null,
	sizeBytes: 3 * GIB,
	kind: "disk-image",
	addedAt: 1,
	usedBy: [],
	checked: true,
	format: "qcow2",
	virtualBytes: 3 * GIB,
	fileBytes: 437e6,
	origin: { kind: "ready", ref: "debian-13", makerDate: "2026-12-17" },
	...over,
});
const system = (id: string, label: string) => ({
	id,
	label,
	host: "example.com",
	signed: false,
	check: "Checksum from the maker's server over https",
	listDate: null,
	have: [],
});

const mocks = vi.hoisted(() => ({
	list: vi.fn(),
	isoList: vi.fn(),
	readyList: vi.fn(),
	readyGet: vi.fn(),
	create: vi.fn(),
	keys: vi.fn(),
	features: vi.fn(),
	boxesList: vi.fn(),
	jobWatch: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			capacity: { query: async () => CAPACITY },
			places: { query: async () => [] },
			create: { mutate: mocks.create },
			statsLive: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		iso: {
			list: { query: mocks.isoList },
			ready: {
				list: { query: mocks.readyList },
				get: { mutate: mocks.readyGet },
			},
		},
		sshKeys: { list: { query: mocks.keys } },
		features: { list: { query: mocks.features } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
		jobs: {
			list: { query: async () => [] },
			watch: { subscribe: mocks.jobWatch },
		},
	},
}));

const watching = new Map<string, (view: JobView) => void>();
const job = (id: string, state: JobView["state"], message = ""): JobView => ({
	id,
	kind: "iso.download",
	state,
	progress: null,
	message,
	steps: [],
	target: null,
	createdAt: 1,
	updatedAt: 2,
	result: null,
});

let queryClient: QueryClient;
function show(path: string) {
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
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
	const wizard = createRoute({
		getParentRoute: () => root,
		path: "/machines/new",
		validateSearch: validateNewMachineSearch,
		component: function Wizard() {
			return <NewMachineWizard search={wizard.useSearch()} />;
		},
	});
	const page = createRoute({
		getParentRoute: () => root,
		path: "/machines/$name",
		component: () => <p>Machine page</p>,
	});
	const router = createRouter({
		routeTree: root.addChildren([wizard, page]),
		history: createMemoryHistory({ initialEntries: [path] }),
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}

const user = userEvent.setup();
const press = async (name: string | RegExp) =>
	user.click(await screen.findByRole("button", { name }));
const next = async (times = 1) => {
	for (let i = 0; i < times; i += 1) await press("Next");
};
const step = () =>
	document.querySelector('[aria-current="step"] span')?.textContent;
const sent = () => mocks.create.mock.calls[0]?.[0];

beforeEach(() => {
	mockViewport(true);
	watching.clear();
	mocks.list
		.mockReset()
		.mockResolvedValue([
			machine({ ...DEBIAN, state: "stopped" }),
			machine({ ...WIN11, state: "stopped", memoryMiB: 4096 }),
		]);
	mocks.isoList.mockReset().mockResolvedValue([...ISO_IMAGES, image({})]);
	mocks.readyList
		.mockReset()
		.mockResolvedValue([
			system("debian-13", "Debian 13"),
			system("ubuntu-26.04", "Ubuntu 26.04 LTS"),
		]);
	mocks.readyGet
		.mockReset()
		.mockResolvedValue({ jobId: "downloadjob1", name: "x" });
	mocks.create.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.keys
		.mockReset()
		.mockResolvedValue([{ name: "neod", publicKey: KEY, isDefault: true }]);
	mocks.features
		.mockReset()
		.mockResolvedValue(["machines", "settings", "machines.iso-url"]);
	mocks.boxesList.mockReset().mockResolvedValue([]);
	mocks.jobWatch.mockReset().mockImplementation(({ id }, observer) => {
		watching.set(id, observer.onData);
		return { unsubscribe: () => {} };
	});
});

describe("a ready system", () => {
	it("goes from the system to the machine's page, with a user, neod's key and a password", async () => {
		const router = show("/machines/new?source=ready&system=debian-13");
		expect(await screen.findByText(BUILD)).toBeTruthy();
		await next();
		// no question about the guest system: it is a Linux one
		expect(step()).toBe("Hardware");
		await next();
		expect(step()).toBe("First start");
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		expect(
			screen.getByRole<HTMLSelectElement>("combobox", { name: "SSH key" })
				.value,
		).toBe("neod");
		await user.type(screen.getByLabelText("Password"), PASSWORD);
		await next(3);
		expect(screen.getByText(/^demo signs in over SSH/)).toBeTruthy();
		expect(screen.getByText(`Debian 13 (${BUILD})`)).toBeTruthy();
		expect(document.body.textContent).not.toContain(PASSWORD);
		await press("Create machine");
		expect(sent()).toMatchObject({
			preset: "linux",
			source: { kind: "import", image: { pool: "neo-iso", volume: BUILD } },
			firstStart: {
				user: "demo",
				sshKey: KEY,
				password: PASSWORD,
				guestAgent: true,
			},
		});
		// it comes from its maker, so it has no identity to change
		expect(sent()).not.toHaveProperty("ownIdentity");
		await waitFor(() => expect(watching.has("abcdefghijkl")).toBe(true));
		act(() => watching.get("abcdefghijkl")?.(job("abcdefghijkl", "succeeded")));
		// the page that says how far the first start is, not the console
		await screen.findByText("Machine page");
		expect(router.state.location.href).toBe("/machines/debian-01");
	});

	it("asks for the password again after a job that failed, and makes nothing without it", async () => {
		show("/machines/new?source=ready&system=debian-13");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await user.type(screen.getByLabelText("Password"), PASSWORD);
		await next(3);
		await press("Create machine");
		await waitFor(() => expect(watching.has("abcdefghijkl")).toBe(true));
		act(() =>
			watching.get("abcdefghijkl")?.(job("abcdefghijkl", "failed", "No room")),
		);
		await press("Back to review");
		// neod's key is still chosen, so nothing else would say that the password is gone
		expect(step()).toBe("First start");
		expect(screen.getByLabelText<HTMLInputElement>("Password").value).toBe("");
		expect(screen.getByText("Type the password again")).toBeTruthy();
		await next();
		expect(step()).toBe("First start");
		expect(screen.getByRole("alert").textContent).toContain(
			"Type the password again",
		);
		expect(mocks.create).toHaveBeenCalledTimes(1);
		await user.type(screen.getByLabelText("Password"), "another one 2");
		expect(screen.queryByText("Type the password again")).toBeNull();
		await next(3);
		await press("Create machine");
		expect(mocks.create).toHaveBeenCalledTimes(2);
		expect(mocks.create.mock.calls[1]?.[0]).toMatchObject({
			firstStart: { user: "demo", sshKey: KEY, password: "another one 2" },
		});
	});

	it("goes on without the password only when the owner says so", async () => {
		show("/machines/new?source=ready&system=debian-13");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await user.type(screen.getByLabelText("Password"), PASSWORD);
		await next(3);
		await press("Create machine");
		await waitFor(() => expect(watching.has("abcdefghijkl")).toBe(true));
		act(() => watching.get("abcdefghijkl")?.(job("abcdefghijkl", "failed")));
		await press("Back to review");
		await press("Use only the key");
		await next(3);
		await press("Create machine");
		expect(mocks.create.mock.calls[1]?.[0]?.firstStart).toEqual({
			user: "demo",
			sshKey: KEY,
			guestAgent: true,
		});
	});

	it("goes back to the review after a failed job when there was no password", async () => {
		show("/machines/new?source=ready&system=debian-13");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await next(3);
		await press("Create machine");
		await waitFor(() => expect(watching.has("abcdefghijkl")).toBe(true));
		act(() => watching.get("abcdefghijkl")?.(job("abcdefghijkl", "failed")));
		await press("Back to review");
		expect(step()).toBe("Review");
	});

	it("keeps a pasted key when neod's keys arrive after it", async () => {
		let arrive: (keys: unknown[]) => void = () => {};
		mocks.keys.mockReturnValue(
			new Promise((resolve) => {
				arrive = resolve;
			}),
		);
		show("/machines/new?source=ready&system=debian-13");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		const mine = `${KEY} me@laptop`;
		await user.click(screen.getByLabelText("Public key"));
		await user.paste(mine);
		await act(async () =>
			arrive([{ name: "neod", publicKey: KEY, isDefault: true }]),
		);
		expect(await screen.findByRole("option", { name: /^neod/ })).toBeTruthy();
		expect(screen.getByLabelText<HTMLTextAreaElement>("Public key").value).toBe(
			mine,
		);
		await next(3);
		await press("Create machine");
		expect(sent()?.firstStart.sshKey).toBe(mine);
	});

	it("keeps the password out of the address, the stores of the browser and the cached answers", async () => {
		const router = show("/machines/new?source=ready");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await user.type(screen.getByLabelText("Password"), PASSWORD);
		await next(3);
		await press("Create machine");
		await waitFor(() => expect(mocks.create).toHaveBeenCalled());
		const kept = JSON.stringify([
			router.state.location,
			{ ...localStorage },
			{ ...sessionStorage },
			queryClient
				.getQueryCache()
				.getAll()
				.map((q) => [q.queryKey, q.state.data]),
			queryClient
				.getMutationCache()
				.getAll()
				.map((m) => m.state),
		]);
		expect(kept).not.toContain(PASSWORD);
		// a wizard that goes back after a failure has forgotten it
		await waitFor(() => expect(watching.has("abcdefghijkl")).toBe(true));
		act(() =>
			watching.get("abcdefghijkl")?.(job("abcdefghijkl", "failed", "No room")),
		);
		await press("Back to review");
		expect(screen.getByLabelText<HTMLInputElement>("Password").value).toBe("");
	});

	it("downloads the system on the way, and uses it as soon as it is there", async () => {
		mocks.isoList.mockResolvedValue(ISO_IMAGES);
		show("/machines/new?source=ready&system=debian-13");
		await screen.findByText(/Debian 13 is not in the library yet/);
		await next();
		expect(screen.getByText(/Download the ready system first/)).toBeTruthy();
		await press("Download Debian 13");
		expect(mocks.readyGet).toHaveBeenCalledWith({ id: "debian-13" });
		await waitFor(() => expect(watching.has("downloadjob1")).toBe(true));
		expect(
			screen.queryByRole("button", { name: "Download Debian 13" }),
		).toBeNull();
		mocks.isoList.mockResolvedValue([...ISO_IMAGES, image({})]);
		act(() => watching.get("downloadjob1")?.(job("downloadjob1", "succeeded")));
		expect(await screen.findByText(BUILD)).toBeTruthy();
		await next();
		expect(step()).toBe("Hardware");
	});

	it("says why the download failed, and offers it again", async () => {
		mocks.isoList.mockResolvedValue(ISO_IMAGES);
		show("/machines/new?source=ready");
		await press("Download Debian 13");
		await waitFor(() => expect(watching.has("downloadjob1")).toBe(true));
		act(() =>
			watching.get("downloadjob1")?.(
				job("downloadjob1", "failed", "The checksum does not fit"),
			),
		);
		expect(await screen.findByText("The checksum does not fit")).toBeTruthy();
		expect(
			await screen.findByRole("button", { name: "Download Debian 13" }),
		).toBeTruthy();
	});

	it("does not go on without a way to sign in", async () => {
		mocks.keys.mockRejectedValue(trpcError("no vault", "UNAVAILABLE"));
		show("/machines/new?source=ready");
		await screen.findByText(BUILD);
		await next(3);
		expect(screen.getByRole("alert").textContent).toContain(
			"Enter the name to sign in with",
		);
		await user.type(screen.getByLabelText("Name to sign in with"), "root");
		expect(screen.getByText(/root is not possible/)).toBeTruthy();
		await user.clear(screen.getByLabelText("Name to sign in with"));
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await next();
		expect(
			screen.getByText(/Choose an SSH key or set a password/),
		).toBeTruthy();
		// without neod's keys there is one to paste
		await user.type(screen.getByLabelText("Public key"), "nonsense");
		expect(screen.getByText(/That is not a public SSH key/)).toBeTruthy();
		await user.clear(screen.getByLabelText("Public key"));
		await user.type(screen.getByLabelText("Public key"), KEY);
		await next();
		expect(step()).toBe("Disk");
	});

	it("does not let the disk be smaller than the one in the image", async () => {
		mocks.isoList.mockResolvedValue([image({ virtualBytes: 61 * GIB })]);
		show("/machines/new?source=ready");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await next();
		const slider = screen.getByRole<HTMLInputElement>("slider", {
			name: "Disk size",
		});
		expect([slider.min, slider.value]).toEqual(["65", "65"]);
		expect(screen.getByText(/The disk in the image needs/)).toBeTruthy();
		await next(2);
		await press("Create machine");
		expect(sent()).toMatchObject({ diskGiB: 65 });
	});

	it("shows the server's refusal and stays", async () => {
		mocks.create.mockRejectedValue(
			trpcError("First starts are not set up here", "UNAVAILABLE"),
		);
		show("/machines/new?source=ready");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await next(3);
		await press("Create machine");
		expect(
			await screen.findByText("First starts are not set up here"),
		).toBeTruthy();
	});

	it("goes to the box that is picked", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL, SECOND]);
		show("/machines/new?source=ready");
		await screen.findByText(BUILD);
		await next(2);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await next(2);
		expect(step()).toBe("Where");
		await user.click(
			await screen.findByRole("radio", { name: new RegExp(SECOND.name) }),
		);
		await next(2);
		await press("Create machine");
		expect(sent()).toMatchObject({
			box: SECOND.id,
			source: { kind: "import", from: "local" },
			firstStart: { user: "demo" },
		});
	});

	it("is not offered without downloads from the internet", async () => {
		mocks.features.mockResolvedValue(["machines"]);
		show("/machines/new?source=ready");
		await screen.findByRole("radio", { name: /Install from an ISO/ });
		expect(screen.queryByRole("radio", { name: /Ready system/ })).toBeNull();
	});

	it("has no accessibility violations at the first start", async () => {
		show("/machines/new?source=ready");
		await screen.findByText(BUILD);
		await next(2);
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("a disk image", () => {
	const go = async (over: Partial<IsoImage>) => {
		mocks.isoList.mockResolvedValue([image({ name: "a.qcow2", ...over })]);
		show("/machines/new?source=import&image=a.qcow2");
		await screen.findByRole("combobox", { name: "Disk image" });
		await next(3);
		expect(step()).toBe("First start");
	};
	const identity = () =>
		screen.getByRole<HTMLInputElement>("switch", {
			name: "Give it its own identity",
		}).checked;
	const withUser = () =>
		screen.getByRole<HTMLInputElement>("switch", {
			name: "Set up a user at the first start",
		}).checked;

	it("made from a machine gets its own identity, and no user, unless the owner says so", async () => {
		await go({ origin: { kind: "machine", ref: "base" } });
		expect([identity(), withUser()]).toEqual([true, false]);
		expect(screen.getByText(/Start the copy while base is off/)).toBeTruthy();
		await next(3);
		expect(
			screen.getByText("Its own name, machine ID and SSH host keys"),
		).toBeTruthy();
		await press("Create machine");
		expect(sent()).toMatchObject({ ownIdentity: true });
		expect(sent()).not.toHaveProperty("firstStart");
	});

	it("that was uploaded stays who it is, unless the owner says so", async () => {
		await go({ origin: { kind: "upload" } });
		expect([identity(), withUser()]).toEqual([false, false]);
		await user.click(
			screen.getByRole("switch", { name: "Set up a user at the first start" }),
		);
		await user.type(screen.getByLabelText("Name to sign in with"), "demo");
		await next(3);
		await press("Create machine");
		expect(sent()).toMatchObject({
			ownIdentity: false,
			firstStart: { user: "demo" },
		});
	});

	it("of a size neod does not know yet says that it is read later", async () => {
		await go({ checked: false, virtualBytes: undefined, origin: undefined });
		await next();
		expect(
			screen.getByText(/reads the size of this image when it makes/),
		).toBeTruthy();
	});

	it("with Windows in it is not asked about a user", async () => {
		mocks.isoList.mockResolvedValue([image({ name: "win.vhdx" })]);
		show("/machines/new?source=import&image=win.vhdx");
		await screen.findByRole("combobox", { name: "Disk image" });
		await next(3);
		expect(step()).toBe("Disk");
		await next(2);
		await press("Create machine");
		expect(sent()).not.toHaveProperty("firstStart");
		expect(sent()).not.toHaveProperty("ownIdentity");
	});
});

describe("a clone", () => {
	it.each([
		[DEBIAN.name, true, /Its own name, machine ID and SSH host keys/],
		[WIN11.name, false, /neod cannot do this in Windows itself/],
	])("of %s: own identity %s", async (name, on, text) => {
		show(`/machines/new?source=clone&clone=${name}`);
		const choice = await screen.findByRole<HTMLInputElement>("switch", {
			name: "Give it its own identity",
		});
		expect(choice.checked).toBe(on);
		const group = choice.closest(".fgroup") as HTMLElement;
		expect(within(group).getByText(text)).toBeTruthy();
		await user.click(choice);
		await next(4);
		await press("Create machine");
		expect(sent()).toMatchObject({
			source: { kind: "clone", from: name },
			ownIdentity: !on,
		});
	});
});

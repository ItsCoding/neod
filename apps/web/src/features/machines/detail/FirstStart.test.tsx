import type { FirstStart, Machine, MachineDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { Kv } from "@/components/ui/kv";
import { ToastProvider } from "@/components/ui/toast";
import { DEBIAN, detailOf, WIN11 } from "@/features/machines/test-fixtures";
import {
	LOCAL,
	SECOND,
} from "@/features/settings/boxes/hardware/test-fixtures";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { CloneDialog } from "./CloneDialog";
import { FirstStartNotice, firstStartFacts } from "./FirstStartNotice";
import { HardwareTab } from "./HardwareTab";
import { MakeImageDialog } from "./MakeImageDialog";

const mocks = vi.hoisted(() => ({
	done: vi.fn(),
	create: vi.fn(),
	plan: vi.fn(),
	fromDisk: vi.fn(),
	jobWatch: vi.fn(),
	boxesList: vi.fn(),
	list: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			list: { query: mocks.list },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
			places: { query: async () => [] },
			create: { mutate: mocks.create },
			firstStart: { done: { mutate: mocks.done } },
		},
		iso: {
			fromDiskPlan: { query: mocks.plan },
			fromDisk: { mutate: mocks.fromDisk },
		},
		jobs: {
			list: { query: async () => [] },
			watch: { subscribe: mocks.jobWatch },
		},
		features: { list: { query: async () => ["machines", "settings"] } },
		boxes: {
			list: { query: mocks.boxesList },
			watch: { subscribe: () => ({ unsubscribe: () => {} }) },
		},
	},
}));

const FIRST: FirstStart = {
	kind: "first",
	way: "cloud-init",
	state: "waiting",
	source: null,
	user: "demo",
	givenAt: null,
	doneAt: null,
	reason: null,
	commands: [],
};
const COPY: FirstStart = {
	...FIRST,
	kind: "identity",
	way: "agent",
	user: null,
	source: "base",
};
const DISK = {
	target: "vda",
	bus: "virtio",
	pool: "neo-vms",
	volume: "a.qcow2",
	path: "/x/a.qcow2",
	format: "qcow2",
	capacityBytes: 40e9,
	allocationBytes: 4e9,
	readonly: false,
} as const;

const of = (
	firstStart: FirstStart | undefined,
	over: Partial<Machine> = {},
): MachineDetail => ({
	...detailOf({ ...DEBIAN, state: "stopped", ...over }),
	disks: [DISK],
	...(firstStart ? { firstStart } : {}),
});

function show(node: ReactNode) {
	const root = createRootRoute({
		component: () => (
			<ToastProvider>
				<main>
					<h1>Machine</h1>
					{node}
				</main>
			</ToastProvider>
		),
	});
	const router = createRouter({
		routeTree: root,
		history: createMemoryHistory({ initialEntries: ["/machines/x"] }),
	});
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
}
const notice = () => screen.findByRole("region", { name: "First start" });
const user = userEvent.setup();

beforeEach(() => {
	mockViewport(true);
	mocks.done.mockReset().mockResolvedValue({ ok: true });
	mocks.create.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.plan.mockReset().mockResolvedValue({
		contains: "The image holds everything that is on this disk.",
		prepare: {
			why: "Run this in the machine right before you shut it down.",
			command: "sudo cloud-init clean --logs --machine-id",
		},
	});
	mocks.fromDisk.mockReset().mockResolvedValue({ jobId: "abcdefghijkl" });
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.boxesList.mockReset().mockResolvedValue([]);
	mocks.list.mockReset().mockResolvedValue([DEBIAN]);
});

describe("the first start of a new system", () => {
	it("says what is waited for, and what has to wait with it and why", async () => {
		show(<FirstStartNotice m={of(FIRST)} />);
		const box = await notice();
		expect(box.textContent).toContain("It waits for its first start");
		expect(box.textContent).toContain("the user demo");
		expect(box.textContent).toContain(
			"Snapshots, copies, images, backups and moves have to wait",
		);
		expect(box.textContent).toContain("the CD in its drive still holds");
	});

	it("says that it is at it while the machine runs", async () => {
		show(<FirstStartNotice m={of(FIRST, { state: "running" })} />);
		expect((await notice()).textContent).toContain("This is its first start");
	});

	it("is ended only after saying what that means, and a held drive is told in the dialog", async () => {
		mocks.done.mockRejectedValueOnce(
			trpcError(
				"The CD of the first start could not be taken out. Shut the machine down, and try again",
				"CONFLICT",
			),
		);
		show(<FirstStartNotice m={of(FIRST)} />);
		await user.click(
			within(await notice()).getByRole("button", {
				name: "End the first start…",
			}),
		);
		const dialog = await screen.findByRole("dialog");
		expect(dialog.textContent).toContain(
			"the user demo is not made and nobody can sign in",
		);
		expect(mocks.done).not.toHaveBeenCalled();
		const end = within(dialog).getByRole("button", {
			name: "End the first start",
		});
		await user.click(end);
		expect(
			await within(dialog).findByText(/Shut the machine down/),
		).toBeTruthy();
		await user.click(end);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		expect(mocks.done).toHaveBeenLastCalledWith({ name: DEBIAN.name });
	});

	it("that failed says why, and is put aside with Done", async () => {
		show(
			<FirstStartNotice
				m={of({ ...FIRST, state: "failed", reason: "cloud-init said no" })}
			/>,
		);
		const box = await notice();
		expect(box.textContent).toContain("cloud-init said no. The user");
		expect(box.textContent).not.toContain("have to wait");
		await user.click(within(box).getByRole("button", { name: "Done" }));
		expect(mocks.done).toHaveBeenCalledWith({ name: DEBIAN.name });
	});

	it("leaves the page once it is over, and the details keep the name to sign in with", async () => {
		const m = of({ ...FIRST, state: "given" });
		show(
			<>
				<FirstStartNotice m={m} />
				<Kv items={firstStartFacts(m)} />
			</>,
		);
		expect(await screen.findByText("demo")).toBeTruthy();
		expect(screen.getByText(/has not confirmed it: try to/)).toBeTruthy();
		expect(screen.queryByRole("region")).toBeNull();
		expect(
			firstStartFacts(of({ ...FIRST, state: "confirmed" })).map((f) => f.value),
		).toEqual(["demo", "Done"]);
		expect(firstStartFacts(of(undefined))).toEqual([]);
		// what the owner said is not told as the machine's word
		expect(
			(["given", "confirmed"] as const).map(
				(state) =>
					firstStartFacts(of({ ...FIRST, state, way: "by-hand" })).at(-1)
						?.value,
			),
		).toEqual(["You ended it", "You marked it as done"]);
	});

	it("has no accessibility violations", async () => {
		show(<FirstStartNotice m={of(FIRST)} />);
		await notice();
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

describe("the identity of a copy", () => {
	it("says whose identity it has until then", async () => {
		show(<FirstStartNotice m={of(COPY)} />);
		const box = await notice();
		expect(box.textContent).toContain("Start it while base is off.");
		// the server refuses to end it, so there is no button for that
		expect(box.textContent).toContain("That ends by itself");
		expect(within(box).queryByRole("button")).toBeNull();
		// a copy may be copied and backed up: only a first set-up holds a secret
		expect(box.textContent).not.toContain("have to wait");
	});

	it("shows the server's reason and commands where neod cannot do it", async () => {
		show(
			<FirstStartNotice
				m={of({
					...COPY,
					way: "by-hand",
					state: "by-hand",
					reason: "It has no guest agent that answers",
					commands: ["sudo ssh-keygen -A", "sudo reboot"],
				})}
			/>,
		);
		const box = await notice();
		expect(box.textContent).toContain("It still has the identity of base");
		expect(box.textContent).toContain("It has no guest agent that answers");
		expect(box.textContent).toContain("sudo ssh-keygen -A");
		await user.click(within(box).getByRole("button", { name: "Done" }));
		expect(mocks.done).toHaveBeenCalledTimes(1);
	});

	it.each([
		[DEBIAN, true],
		[WIN11, false],
	])("the clone dialog sends the choice of the owner (%#)", async (m, on) => {
		show(<CloneDialog machine={of(undefined, m)} onClose={() => {}} />);
		const choice = await screen.findByRole<HTMLInputElement>("switch", {
			name: "Give it its own identity",
		});
		expect(choice.checked).toBe(on);
		await user.click(screen.getByRole("button", { name: "Clone machine" }));
		expect(mocks.create).toHaveBeenCalledWith(
			expect.objectContaining({ ownIdentity: on }),
		);
	});

	it("a clone the server refuses shows its sentence", async () => {
		mocks.create.mockRejectedValue(
			trpcError(
				"dev-debian-01 is still at its first start, so a copy of it has to wait",
				"CONFLICT",
			),
		);
		show(<CloneDialog machine={of(FIRST)} onClose={() => {}} />);
		await user.click(
			await screen.findByRole("button", { name: "Clone machine" }),
		);
		expect(await screen.findByText(/is still at its first start/)).toBeTruthy();
	});
});

it("the CD of neod is named in Hardware and cannot be changed there", async () => {
	const seed = (volume: string) => ({
		target: volume ? "sdb" : "sda",
		bus: "sata",
		image: volume ? { pool: "neo-iso" as const, volume } : null,
		path: null,
	});
	show(
		<HardwareTab
			m={{
				...of(FIRST),
				bootOrder: ["cdrom", "disk"],
				cdroms: [seed(""), seed(`neo-seed-${DEBIAN.id}-first.iso`)],
			}}
		/>,
	);
	expect(
		await screen.findByText("CD of neod for the first start"),
	).toBeTruthy();
	expect(screen.getAllByRole("button", { name: "Change" })).toHaveLength(1);
	expect(screen.queryByText(/Eject the installer disc/)).toBeNull();
});

describe("make an image", () => {
	const open = (m: MachineDetail) =>
		show(<MakeImageDialog machine={m} onClose={() => {}} />);
	const make = () => screen.getByRole("button", { name: "Make image" });

	it("shows what stays in it and what to run first, in the server's words, and follows the job", async () => {
		open(of(undefined));
		expect(
			await screen.findByText(/holds everything that is on this disk/),
		).toBeTruthy();
		expect(screen.getByText(/cloud-init clean/)).toBeTruthy();
		const name = screen.getByLabelText<HTMLInputElement>("Name in the library");
		expect(name.value).toMatch(/^dev-debian-01-\d{8}\.qcow2$/);
		await user.clear(name);
		await user.type(name, "base.img");
		expect(screen.getByText("The name ends in .qcow2.")).toBeTruthy();
		await user.clear(name);
		await user.type(name, "base.qcow2");
		await user.click(make());
		expect(mocks.fromDisk).toHaveBeenCalledWith({
			machine: "dev-debian-01",
			target: "vda",
			name: "base.qcow2",
		});
		await waitFor(() => expect(mocks.jobWatch).toHaveBeenCalled());
		const observer = mocks.jobWatch.mock.calls[0]?.[1];
		const view = { id: "abcdefghijkl", steps: [], progress: null, message: "" };
		act(() => observer.onData({ ...view, state: "failed", message: "Full" }));
		expect(await screen.findByText("Full")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Try again" }));
		await waitFor(() => expect(mocks.fromDisk).toHaveBeenCalledTimes(2));
	});

	it("ends with a way to a machine from it", async () => {
		mocks.jobWatch.mockImplementation((_, observer) => {
			queueMicrotask(() =>
				observer.onData({
					id: "abcdefghijkl",
					steps: [],
					progress: null,
					message: "",
					state: "succeeded",
				}),
			);
			return { unsubscribe: () => {} };
		});
		open(of(undefined));
		await screen.findByText(/holds everything/);
		await user.click(make());
		expect(
			(
				await screen.findByRole("link", { name: "Create a machine from it" })
			).getAttribute("href"),
		).toMatch(/source=import&image=dev-debian-01-\d{8}\.qcow2$/);
	});

	it("is held back while the machine is on, with the command to run in it", async () => {
		open(of(undefined, { state: "running" }));
		expect(await screen.findByText(/cloud-init clean/)).toBeTruthy();
		expect(screen.getByText("dev-debian-01 is not off")).toBeTruthy();
		expect(make().getAttribute("aria-disabled")).toBe("true");
		await user.click(make());
		expect(mocks.fromDisk).not.toHaveBeenCalled();
	});

	it("shows the server's refusal", async () => {
		mocks.fromDisk.mockRejectedValue(
			trpcError("Delete the external snapshots first", "CONFLICT"),
		);
		open(of(undefined));
		await screen.findByText(/holds everything/);
		await user.click(make());
		expect(
			await screen.findByText("Delete the external snapshots first"),
		).toBeTruthy();
	});

	it("is not started while what it holds is not known", async () => {
		mocks.plan.mockRejectedValue(new Error("No answer"));
		open(of(undefined));
		expect(await screen.findByText("No answer")).toBeTruthy();
		expect((make() as HTMLButtonElement).disabled).toBe(true);
	});

	it("goes into the library of the box that is picked", async () => {
		mocks.boxesList.mockResolvedValue([LOCAL, SECOND]);
		open(of(undefined));
		await screen.findByText(/holds everything/);
		await user.selectOptions(
			await screen.findByRole("combobox", { name: "Library of" }),
			SECOND.id,
		);
		await user.click(make());
		expect(mocks.fromDisk).toHaveBeenCalledWith(
			expect.objectContaining({ box: SECOND.id }),
		);
	});
});

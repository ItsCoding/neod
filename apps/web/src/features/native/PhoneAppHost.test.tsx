import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGo } from "@/components/shell/nav";
import { ToastProvider } from "@/components/ui/toast";
import { BUILTIN_APPS } from "@/features/desktop/builtin-apps";
import { findApp } from "@/features/desktop/registry";
import { machinesNav } from "@/features/machines/app-nav";
import { ThemeProvider } from "@/lib/theme";
import { mockViewport } from "@/test/media";
import { PhoneAppHost } from "./PhoneAppHost";
import { useScreen } from "./ScreenChrome";

const mocks = vi.hoisted(() => ({ newMachine: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: vi.fn().mockResolvedValue(["machines"]) } },
	},
}));
vi.mock("@/features/desktop/ServiceWindow", () => ({
	default: () => <p>the web app</p>,
}));

// The machine pages stand in for "a root that declares a screen" and "a detail screen with tabs".
vi.mock("@/features/machines/MachinesPage", () => ({
	MachinesPage: () => {
		useScreen({
			title: "Machines",
			subtitle: "3 machines",
			actions: [
				{
					id: "new",
					label: "New machine",
					icon: "plus",
					primary: true,
					onSelect: mocks.newMachine,
				},
			],
		});
		const go = useGo();
		return (
			<button type="button" onClick={() => go("/machines/web01/console")}>
				open web01
			</button>
		);
	},
}));
vi.mock("@/features/machines/detail/MachineDetailPage", () => ({
	MachineDetailPage: ({ name, tab }: { name: string; tab: string }) => {
		const go = useGo();
		return (
			<div>
				<p>
					machine {name} {tab}
				</p>
				<button type="button" onClick={() => go(`/machines/${name}/hardware`)}>
					to hardware
				</button>
			</div>
		);
	},
	resolveTab: (tab: string) => tab,
}));

/** IntersectionObserver that tells the test what the large title does. */
class FakeObserver {
	static all: FakeObserver[] = [];
	constructor(private cb: IntersectionObserverCallback) {
		FakeObserver.all.push(this);
	}
	observe() {}
	disconnect() {}
	unobserve() {}
	takeRecords() {
		return [];
	}
	report(intersecting: boolean) {
		act(() =>
			this.cb(
				[{ isIntersecting: intersecting } as IntersectionObserverEntry],
				this as unknown as IntersectionObserver,
			),
		);
	}
}

beforeEach(() => {
	mockViewport(false);
	FakeObserver.all = [];
	vi.stubGlobal("IntersectionObserver", FakeObserver);
});
afterEach(() => vi.unstubAllGlobals());

function renderHost(props: Partial<Parameters<typeof PhoneAppHost>[0]> = {}) {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<ThemeProvider>
				<ToastProvider>
					<PhoneAppHost
						app="svc:aaaaaaaaaaaa"
						href=""
						visible
						onNavigated={vi.fn()}
						openOther={vi.fn()}
						def={findApp(BUILTIN_APPS, "service")}
						{...props}
					/>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
}

const renderMachines = (href = "/machines") =>
	renderHost({
		app: "machines",
		href,
		def: findApp(BUILTIN_APPS, "machines"),
	});

describe("PhoneAppHost", () => {
	it("an app with a component of its own renders inside an app frame", async () => {
		renderHost();
		expect(await screen.findByText("the web app")).toBeTruthy();
		expect(
			document.querySelector('[data-app-frame="svc:aaaaaaaaaaaa"]'),
		).not.toBeNull();
	});

	it("an app that is not in front stays mounted but hidden and out of reach", async () => {
		renderHost({ visible: false });
		await screen.findByText("the web app");
		const host = document.querySelector<HTMLElement>(
			'[data-phone-app="svc:aaaaaaaaaaaa"]',
		);
		expect(host?.hidden).toBe(true);
		expect(host?.hasAttribute("inert")).toBe(true);
	});
});

describe("PhoneAppHost: navigation bar", () => {
	it("a root shows the large title, its subtitle and its actions, and no back", async () => {
		renderMachines();
		expect(
			await screen.findByRole("heading", { name: "Machines" }),
		).toBeTruthy();
		expect(screen.getByText("3 machines")).toBeTruthy();
		expect(screen.getByRole("button", { name: "New machine" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /^Back to/ })).toBeNull();
	});

	it("an action of the bar runs the screen's own handler", async () => {
		renderMachines();
		await userEvent.click(
			await screen.findByRole("button", { name: "New machine" }),
		);
		expect(mocks.newMachine).toHaveBeenCalledOnce();
	});

	it("the bar always carries a title: the app's while the large title is on screen, the screen's once it has scrolled away (P-92)", async () => {
		renderMachines();
		await screen.findByRole("heading", { name: "Machines" });
		const bar = () =>
			document.querySelector<HTMLElement>(".nx-nav-t") as HTMLElement;
		expect(bar().getAttribute("data-shown")).toBe("true");
		expect(bar().textContent).toBe("Machines");
		FakeObserver.all.at(-1)?.report(false);
		expect(bar().getAttribute("data-shown")).toBe("true");
		FakeObserver.all.at(-1)?.report(true);
		expect(bar().getAttribute("data-shown")).toBe("true");
		expect(bar().textContent).toBe("Machines");
	});

	it("the main action of a screen shows its name beside the icon, not a lone plus", async () => {
		renderMachines();
		const action = await screen.findByRole("button", { name: "New machine" });
		expect(action.textContent).toBe("New");
		expect(action.getAttribute("title")).toBe("New machine");
	});

	it("a detail screen has the parent's title as its back and always shows its title", async () => {
		renderMachines("/machines/web01/console");
		expect(await screen.findByText("machine web01 console")).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Back to Machines" }),
		).toBeTruthy();
		expect(
			document
				.querySelector<HTMLElement>(".nx-nav-t")
				?.getAttribute("data-shown"),
		).toBe("true");
	});

	it("back goes up to the parent, whatever was visited before, and never steps through history", async () => {
		const browserBack = vi.spyOn(window.history, "back");
		const browserGo = vi.spyOn(window.history, "go");
		const user = userEvent.setup();
		renderMachines("/machines");
		await user.click(await screen.findByText("open web01"));
		await screen.findByText("machine web01 console");
		await user.click(screen.getByText("to hardware"));
		await screen.findByText("machine web01 hardware");
		await user.click(screen.getByRole("button", { name: "Back to Machines" }));
		expect(await screen.findByText("open web01")).toBeTruthy();
		expect(browserBack).not.toHaveBeenCalled();
		expect(browserGo).not.toHaveBeenCalled();
	});

	it("a native app's root shows its sections as pill tabs; the active one follows the path", async () => {
		machinesNav.native = true;
		try {
			renderMachines("/machines");
			const tabs = await screen.findByRole("navigation", {
				name: "Machines sections",
			});
			expect(tabs.querySelectorAll("a").length).toBe(2);
			expect(tabs.querySelector('[aria-current="page"]')?.textContent).toBe(
				"Machines",
			);
		} finally {
			machinesNav.native = false;
		}
	});

	it("a pill shows the live count the app gives its root, and a root without one shows none", async () => {
		machinesNav.native = true;
		machinesNav.useCounts = () => ({ library: 7 });
		try {
			renderMachines("/machines");
			const tabs = await screen.findByRole("navigation", {
				name: "Machines sections",
			});
			const pills = [...tabs.querySelectorAll("a")].map((a) => a.textContent);
			expect(pills).toEqual(["Machines", "Disk image library7"]);
		} finally {
			machinesNav.native = false;
			machinesNav.useCounts = undefined;
		}
	});

	it("an app that is not native yet shows no pill tabs: its pages keep their own", async () => {
		renderMachines("/machines");
		await screen.findByRole("heading", { name: "Machines" });
		await waitFor(() =>
			expect(
				screen.queryByRole("navigation", { name: "Machines sections" }),
			).toBeNull(),
		);
	});
});

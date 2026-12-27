import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useGo } from "@/components/shell/nav";
import { Dialog } from "@/components/ui/dialog";
import { ToastProvider } from "@/components/ui/toast";
import { appsFor } from "@/features/desktop/builtin-apps";
import { ThemeProvider } from "@/lib/theme";
import type { FeatureId } from "@/lib/trpc";
import { mockViewport } from "@/test/media";
import { useImmersive } from "./app-host";
import PhoneShell from "./PhoneShell";
import { useScreen } from "./ScreenChrome";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	services: vi.fn(),
	unencrypted: { on: false },
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		desktop: { services: { list: { query: mocks.services } } },
	},
}));
vi.mock("@/lib/connection", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/connection")>()),
	isUnencryptedRemote: () => mocks.unencrypted.on,
}));
vi.mock("@/features/home/HomePage", () => ({
	HomePage: () => (
		<Dialog
			title="Rename it"
			trigger={<button type="button">open a dialog</button>}
		>
			dialog body
		</Dialog>
	),
}));
/** A screen opened inside a page, without an address of its own (a Drop room). */
function Inside({ onBack }: { onBack: () => void }) {
	useScreen({ title: "Inside one", back: { label: "Machines", onBack } });
	return <p>inside</p>;
}
vi.mock("@/features/machines/MachinesPage", () => ({
	MachinesPage: () => {
		const [full, setFull] = useState(true);
		const [inside, setInside] = useState(false);
		const go = useGo();
		useImmersive(full);
		if (inside) return <Inside onBack={() => setInside(false)} />;
		return (
			<div>
				<p>machines console</p>
				<button type="button" onClick={() => setFull(false)}>
					leave full screen
				</button>
				<button type="button" onClick={() => go("/home")}>
					to the overview
				</button>
				<button type="button" onClick={() => setInside(true)}>
					open the one inside
				</button>
			</div>
		);
	},
}));

const FEATURES: FeatureId[] = ["home", "machines", "docker", "terminal"];

function renderShell(initialOpen: string | null = null) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<PhoneShell apps={appsFor(FEATURES)} initialOpen={initialOpen} />
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
}

// An open dialog marks the rest of the page aria-hidden: find the dock by its markup, not by its role.
const dock = () =>
	waitFor(() => {
		const el = document.querySelector<HTMLElement>('nav[aria-label="Dock"]');
		if (!el) throw new Error("no dock");
		return el;
	});
const away = async () => (await dock()).dataset.away;

beforeEach(() => {
	mocks.unencrypted.on = false;
	mocks.features.mockReset().mockResolvedValue(FEATURES);
	mocks.services.mockReset().mockResolvedValue([]);
	localStorage.clear();
	mockViewport(false);
});
afterEach(() => {
	vi.unstubAllGlobals();
	localStorage.clear();
});

describe("PhoneShell: sheets, immersive screens, banner", () => {
	it("the dock is in place while nothing covers it", async () => {
		renderShell("/home");
		await screen.findByRole("button", { name: "open a dialog" });
		expect(await away()).toBeUndefined();
	});

	it("the dock slides away while a dialog is open and comes back", async () => {
		const user = userEvent.setup();
		renderShell("/home");
		await user.click(
			await screen.findByRole("button", { name: "open a dialog" }),
		);
		await screen.findByRole("dialog");
		expect(await away()).toBe("sheet");
		await user.keyboard("{Escape}");
		await waitFor(async () => expect(await away()).toBeUndefined());
	});

	it("the dock slides away while the sheet of a long press is open", async () => {
		renderShell("/home");
		fireEvent.contextMenu(
			within(await dock()).getByRole("button", { name: "Machines" }),
		);
		await screen.findByRole("dialog");
		expect(await away()).toBe("sheet");
	});

	it("an immersive screen hides the dock and the navigation bar", async () => {
		renderShell("/machines");
		await screen.findByText("machines console");
		await waitFor(async () => expect(await away()).toBe("immersive"));
		expect(document.querySelector(".nx-nav")).toBeNull();
	});

	it("leaving the immersive screen brings the dock and the navigation bar back", async () => {
		const user = userEvent.setup();
		renderShell("/machines");
		await waitFor(async () => expect(await away()).toBe("immersive"));
		await user.click(screen.getByRole("button", { name: "leave full screen" }));
		await waitFor(async () => expect(await away()).toBeUndefined());
		expect(document.querySelector(".nx-nav")).not.toBeNull();
	});

	it("an immersive app behind the front one does not hide the dock", async () => {
		const user = userEvent.setup();
		renderShell("/machines");
		await waitFor(async () => expect(await away()).toBe("immersive"));
		await user.click(screen.getByRole("button", { name: "to the overview" }));
		await screen.findByRole("button", { name: "open a dialog" });
		await waitFor(async () => expect(await away()).toBeUndefined());
	});

	it("a screen with its own way back is named in the bar, with no large title above it", async () => {
		const user = userEvent.setup();
		renderShell("/machines");
		await user.click(
			await screen.findByRole("button", { name: "leave full screen" }),
		);
		await user.click(
			screen.getByRole("button", { name: "open the one inside" }),
		);
		const back = await screen.findByRole("button", {
			name: "Back to Machines",
		});
		const bar = back.closest("header") as HTMLElement;
		expect(within(bar).getByText("Inside one").dataset.shown).toBe("true");
		expect(screen.getAllByText("Inside one")).toHaveLength(1);
		await user.click(back);
		expect(
			await screen.findByRole("button", { name: "open the one inside" }),
		).toBeTruthy();
	});

	it("shows the unencrypted-connection banner under the navigation bar", async () => {
		mocks.unencrypted.on = true;
		renderShell("/home");
		const banner = await screen.findByText(
			/This connection is not encrypted. Use the HTTPS address or Tailscale./,
		);
		const bar = document.querySelector(".nx-nav");
		expect(bar).not.toBeNull();
		expect(bar?.compareDocumentPosition(banner)).toBe(
			Node.DOCUMENT_POSITION_FOLLOWING,
		);
	});

	it("shows no banner on an encrypted connection", async () => {
		renderShell("/home");
		await screen.findByRole("button", { name: "open a dialog" });
		expect(screen.queryByText(/This connection is not encrypted/)).toBeNull();
	});

	it("follows the soft keyboard while the shell is mounted", async () => {
		const viewport = Object.assign(new EventTarget(), {
			height: 500,
			offsetTop: 0,
		});
		vi.stubGlobal("visualViewport", viewport);
		vi.stubGlobal("innerHeight", 800);
		const view = renderShell("/home");
		await screen.findByRole("button", { name: "open a dialog" });
		expect(document.documentElement.style.getPropertyValue("--kb")).toBe(
			"300px",
		);
		view.unmount();
		expect(document.documentElement.style.getPropertyValue("--kb")).toBe("");
	});
});

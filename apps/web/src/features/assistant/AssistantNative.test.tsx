import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderNative } from "@/test/render-native";
import { AssistantApiContext, AssistantTransportContext } from "./api";
import { FakeAssistantServer, FakeAssistantTransport } from "./fake-api";

/**
 * The Assistant inside the native shell (a window on a desktop, full screen on a phone): where the chat rail, the thread, the
 * panes and the console live. What the page does on its own (the run slot, approvals, Auto) is tested in AssistantPage.test.tsx.
 */

// The page reads the fake server instead of the real data layer; the Dock's badge reads the same one.
const live = vi.hoisted(() => ({ server: null as unknown }));
vi.mock("./LiveAssistant", () => ({
	LiveAssistant: ({ children }: { children: ReactNode }) => {
		const server = live.server as FakeAssistantServer;
		return (
			<AssistantApiContext.Provider value={server}>
				<AssistantTransportContext.Provider
					value={(id) => new FakeAssistantTransport(server, id)}
				>
					{children}
				</AssistantTransportContext.Provider>
			</AssistantApiContext.Provider>
		);
	},
}));
// The panes are tested on their own (panes/*.test.tsx); here a stand-in says which pane is open.
vi.mock("./panes/AssistantPanes", () => ({
	AssistantPanes: ({ ctx }: { ctx: { name: string } }) => (
		<div data-testid="pane-body">pane {ctx.name}</div>
	),
}));
// jsdom has no layout: the chat's scroll-follower asks for a few things it lacks.
beforeEach(() => {
	window.scrollTo = () => {};
	live.server = new FakeAssistantServer();
});
afterEach(() => {
	live.server = null;
});

const FEATURES = ["home", "assistant", "settings"] as const;
const CHAT = "Install Debian 13 on web01";
const OTHER = "Why is tracker slow?";

async function frameOf(): Promise<HTMLElement> {
	return waitFor(() => {
		const frames = document.querySelectorAll<HTMLElement>(
			'[data-app-frame="assistant"]',
		);
		if (frames.length === 0) throw new Error("no Assistant frame yet");
		expect(frames).toHaveLength(1);
		return frames[0] as HTMLElement;
	});
}
/** The open chat's title in the page's header. */
const titleIs = (el: HTMLElement, title: string) =>
	waitFor(() =>
		expect(el.querySelector(".asst-ttl b")?.textContent).toBe(title),
	);
const rail = (el: HTMLElement) =>
	within(el).queryByRole("complementary", { name: "Chats" });

describe("the Assistant in a desktop window", () => {
	it("has the chat rail in the window's sidebar and the chat in the main column", async () => {
		renderNative("/assistant", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		expect(side).toBeTruthy();
		const sidebarRail = await within(side).findByRole("complementary", {
			name: "Chats",
		});
		expect(
			within(sidebarRail).getByRole("searchbox", { name: "Search chats" }),
		).toBeTruthy();
		expect(
			within(sidebarRail).getByRole("button", { name: "New chat" }),
		).toBeTruthy();
		expect(
			await within(sidebarRail).findByRole("button", { name: CHAT }),
		).toBeTruthy();
		// not twice: the main column has no rail of its own
		expect(rail(main)).toBeNull();
		expect(
			await within(main).findByRole("textbox", {
				name: "Message the Assistant",
			}),
		).toBeTruthy();
		// the rail's footer is the rail's: Memory, House rules, Settings and the month's cost
		for (const name of ["Memory", "House rules", "Assistant settings"]) {
			expect(within(sidebarRail).getByRole("button", { name })).toBeTruthy();
		}
		expect(within(sidebarRail).getByText(/This month/)).toBeTruthy();
	});

	it("opens a chat from the rail in the same window", async () => {
		const user = userEvent.setup();
		renderNative("/assistant", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		await user.click(await within(side).findByRole("button", { name: OTHER }));
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		await titleIs(main, OTHER);
		expect(document.querySelectorAll(".wm-win")).toHaveLength(1);
		expect(
			within(side)
				.getByRole("button", { name: OTHER })
				.getAttribute("aria-current"),
		).toBe("true");
	});

	it("the three-dot menu of a row has Export as Markdown and Delete", async () => {
		const user = userEvent.setup();
		renderNative("/assistant", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		await user.click(
			await within(side).findByRole("button", {
				name: `Actions for ${OTHER}`,
			}),
		);
		expect(
			await screen.findByRole("menuitem", { name: /Export as Markdown/ }),
		).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: /Delete/ })).toBeTruthy();
	});

	it("Memory is a screen of the window: the rail stays, the chat is under it, and Back to the chat returns", async () => {
		const user = userEvent.setup();
		renderNative(`/assistant/c3`, { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const side = frame.querySelector<HTMLElement>(".nx-side") as HTMLElement;
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		await titleIs(main, OTHER);
		await user.click(
			await within(side).findByRole("button", { name: "Memory" }),
		);
		expect((await within(main).findByTestId("pane-body")).textContent).toBe(
			"pane memory",
		);
		expect(
			within(side)
				.getByRole("button", { name: "Memory" })
				.getAttribute("aria-current"),
		).toBe("true");
		expect(rail(frame)).toBeTruthy();
		await user.click(
			within(main).getByRole("button", { name: "Back to the chat" }),
		);
		await waitFor(() =>
			expect(within(main).queryByTestId("pane-body")).toBeNull(),
		);
		// the chat that was open is the one that comes back
		await titleIs(main, OTHER);
	});

	it("a deep link to a pane opens that pane", async () => {
		renderNative("/assistant/rules", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		expect((await within(main).findByTestId("pane-body")).textContent).toBe(
			"pane rules",
		);
	});

	it("a wide window shows no console pane for a chat without a machine or a run, and no toggle for it", async () => {
		renderNative("/assistant/c1", { device: "desktop", features: FEATURES });
		const frame = await frameOf();
		const main = frame.querySelector<HTMLElement>(".nx-main") as HTMLElement;
		await within(main).findByRole("textbox", { name: "Message the Assistant" });
		expect(
			within(main).queryByRole("complementary", { name: "Console" }),
		).toBeNull();
		expect(within(main).queryByRole("button", { name: "Console" })).toBeNull();
	});
});

describe("the Assistant in a narrow window", () => {
	it("shows the chat list as the root and a chat once one is opened", async () => {
		const user = userEvent.setup();
		renderNative("/assistant", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(frame.querySelector(".nx-side")).toBeNull();
		await within(frame).findByRole("complementary", { name: "Chats" });
		expect(
			within(frame).queryByRole("textbox", { name: "Message the Assistant" }),
		).toBeNull();
		await user.click(await within(frame).findByRole("button", { name: OTHER }));
		expect(
			await within(frame).findByRole("textbox", {
				name: "Message the Assistant",
			}),
		).toBeTruthy();
		expect(rail(frame)).toBeNull();
	});

	it("a chat has a way back to the list, and the list reaches New chat, Memory, House rules and Settings", async () => {
		const user = userEvent.setup();
		renderNative("/assistant/c3", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		await within(frame).findByRole("textbox", {
			name: "Message the Assistant",
		});
		await user.click(
			within(frame).getByRole("button", { name: "Back to the list" }),
		);
		await within(frame).findByRole("complementary", { name: "Chats" });
		expect(
			within(frame).queryByRole("textbox", { name: "Message the Assistant" }),
		).toBeNull();
		for (const name of [
			"New chat",
			"Memory",
			"House rules",
			"Assistant settings",
		]) {
			expect(within(frame).getByRole("button", { name })).toBeTruthy();
		}
		// New chat opens a new chat, and that one has the way back too
		await user.click(within(frame).getByRole("button", { name: "New chat" }));
		await within(frame).findByRole("textbox", {
			name: "Message the Assistant",
		});
		expect(
			within(frame).getByRole("button", { name: "Back to the list" }),
		).toBeTruthy();
	});

	it.each([
		["memory", "Memory"],
		["rules", "House rules"],
		["settings", "Assistant settings"],
	])("the %s pane has a way back to the list", async (pane, label) => {
		const user = userEvent.setup();
		renderNative("/assistant", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		await user.click(await within(frame).findByRole("button", { name: label }));
		expect((await within(frame).findByTestId("pane-body")).textContent).toBe(
			`pane ${pane}`,
		);
		await user.click(
			within(frame).getByRole("button", { name: "Back to the list" }),
		);
		await within(frame).findByRole("complementary", { name: "Chats" });
		expect(within(frame).queryByTestId("pane-body")).toBeNull();
	});
});

describe("the console screen of a narrow window", () => {
	it("keeps the window's title bar: only the phone's console screen is immersive", async () => {
		renderNative("/assistant/c1?pane=console", {
			device: "desktop",
			width: 600,
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("complementary", { name: "Console" }),
		).toBeTruthy();
		const win = document.querySelector(".wm-win") as HTMLElement;
		expect(win.classList.contains("is-chromeless")).toBe(false);
	});
});

describe("the Assistant on the phone", () => {
	it("has the chat list as the root with the large title, a chat pushed on it, and Back returns to the list", async () => {
		const user = userEvent.setup();
		renderNative("/assistant", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(frame.querySelector(".nx-side")).toBeNull();
		await within(frame).findByRole("complementary", { name: "Chats" });
		expect(document.querySelector(".nx-large")?.textContent).toContain(
			"Assistant",
		);
		expect(
			within(frame).queryByRole("textbox", { name: "Message the Assistant" }),
		).toBeNull();
		await user.click(await within(frame).findByRole("button", { name: OTHER }));
		expect(
			await within(frame).findByRole("textbox", {
				name: "Message the Assistant",
			}),
		).toBeTruthy();
		// the chat has no rail button of its own: the navigation bar's Back goes up to the list
		expect(within(frame).queryByRole("button", { name: "Chats" })).toBeNull();
		await user.click(
			await screen.findByRole("button", { name: "Back to Assistant" }),
		);
		await within(frame).findByRole("complementary", { name: "Chats" });
		expect(
			within(frame).queryByRole("textbox", { name: "Message the Assistant" }),
		).toBeNull();
	});

	it("New chat opens a new chat as a screen", async () => {
		const user = userEvent.setup();
		renderNative("/assistant", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("button", { name: "New chat" }),
		);
		expect(
			await within(frame).findByRole("textbox", {
				name: "Message the Assistant",
			}),
		).toBeTruthy();
		expect(rail(frame)).toBeNull();
	});

	it("Memory, House rules and Settings are screens pushed on the list; Back returns to the list", async () => {
		const user = userEvent.setup();
		renderNative("/assistant", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("button", { name: "House rules" }),
		);
		expect((await within(frame).findByTestId("pane-body")).textContent).toBe(
			"pane rules",
		);
		await user.click(
			await screen.findByRole("button", { name: "Back to Assistant" }),
		);
		await within(frame).findByRole("complementary", { name: "Chats" });
	});

	it("the console is a screen of its own (?pane=console): immersive, with the way back to the chat", async () => {
		const user = userEvent.setup();
		renderNative("/assistant/c1?pane=console", {
			device: "phone",
			features: FEATURES,
		});
		const frame = await frameOf();
		expect(
			await within(frame).findByRole("complementary", { name: "Console" }),
		).toBeTruthy();
		// immersive: the navigation bar is gone
		expect(document.querySelector(".nx-nav")).toBeNull();
		await user.click(
			within(frame).getByRole("button", { name: "Close the console" }),
		);
		await waitFor(() =>
			expect(
				within(frame).queryByRole("complementary", { name: "Console" }),
			).toBeNull(),
		);
		expect(
			await within(frame).findByRole("textbox", {
				name: "Message the Assistant",
			}),
		).toBeTruthy();
	});

	it("the autonomy and the model are one chip that opens a sheet", async () => {
		const user = userEvent.setup();
		renderNative("/assistant/c1", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		await user.click(
			await within(frame).findByRole("button", { name: /Normal · Sonnet/ }),
		);
		expect(
			await screen.findByRole("dialog", { name: "Autonomy and model" }),
		).toBeTruthy();
		expect(screen.getByText("For this chat only.")).toBeTruthy();
	});

	it("the chat's Console button opens the console screen", async () => {
		const user = userEvent.setup();
		renderNative("/assistant/c1", { device: "phone", features: FEATURES });
		const frame = await frameOf();
		expect(
			within(frame).queryByRole("complementary", { name: "Console" }),
		).toBeNull();
		await user.click(
			await within(frame).findByRole("button", { name: "Console" }),
		);
		expect(
			await within(frame).findByRole("complementary", { name: "Console" }),
		).toBeTruthy();
	});
});

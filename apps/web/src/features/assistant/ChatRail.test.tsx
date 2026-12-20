import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AssistantChat } from "@neo/shared";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { ChatRail } from "./ChatRail";

// The chat list: each row has a three-dot menu (Export as Markdown, Delete) where the delete button used to be.

const NOW = Date.UTC(2026, 10, 23, 12, 0);

const chat = (id: string, title: string): AssistantChat => ({
	id,
	title,
	model: "claude-sonnet-5-5",
	level: "normal",
	state: "idle",
	costMicros: 0,
	needsYou: false,
	grantedMachines: [],
	webGranted: false,
	createdAt: NOW,
	updatedAt: NOW,
});

function setup(over: { owner?: string | null; chats?: AssistantChat[] } = {}) {
	const props = {
		onOpen: vi.fn(),
		onNew: vi.fn(),
		onDelete: vi.fn(async (_id: string) => {}),
		onExport: vi.fn(async (_chat: AssistantChat) => {}),
		onPane: vi.fn(),
	};
	render(
		<ChatRail
			chats={over.chats ?? [chat("c1", "Disk check")]}
			activeId="c1"
			slot={{ owner: over.owner ?? null, state: "idle" }}
			slim={false}
			now={NOW}
			monthMicros={0}
			warnMonthUsd={100}
			pane={null}
			{...props}
		/>,
	);
	return props;
}

beforeEach(() => {
	mockViewport(true);
});

describe("a row's structure and its CSS", () => {
	const css = readFileSync(resolve(__dirname, "assistant.css"), "utf8");

	it("has the title button and the menu button as siblings in the row, not nested", () => {
		const { container } = render(
			<ChatRail
				chats={[chat("c1", "Disk check")]}
				activeId="c1"
				slot={{ owner: null, state: "idle" }}
				slim={false}
				now={NOW}
				monthMicros={0}
				warnMonthUsd={100}
				pane={null}
				onOpen={vi.fn()}
				onNew={vi.fn()}
				onDelete={vi.fn(async () => {})}
				onExport={vi.fn(async () => {})}
				onPane={vi.fn()}
			/>,
		);
		const row = container.querySelector(".asst-row");
		const title = row?.querySelector(".asst-rb .asst-rt b");
		const menu = row?.querySelector(".asst-rx");
		expect(title?.textContent).toBe("Disk check");
		expect(menu).not.toBeNull();
		expect(row?.querySelector(".asst-rb")?.contains(menu ?? null)).toBe(false);
	});

	it("draws a chat as a sidebar row: the icon first, the state dot last, and the groups under the sidebar heading", () => {
		const { container } = render(
			<ChatRail
				chats={[chat("c1", "Disk check")]}
				activeId="c1"
				slot={{ owner: null, state: "idle" }}
				slim={false}
				now={NOW}
				monthMicros={0}
				warnMonthUsd={100}
				pane={null}
				onOpen={vi.fn()}
				onNew={vi.fn()}
				onDelete={vi.fn(async () => {})}
				onExport={vi.fn(async () => {})}
				onPane={vi.fn()}
			/>,
		);
		const kids = [...(container.querySelector(".asst-rb")?.children ?? [])];
		expect(kids[0]?.className).toBe("nv-l");
		expect(kids[0]?.querySelector("svg.i")).not.toBeNull();
		expect(kids.at(-1)?.className).toContain("asst-sd");
		expect(
			container.querySelector(".asst-list .nv-h .nv-title"),
		).not.toBeNull();
	});

	it("on touch the title stops 32 px short of the always-visible menu button", () => {
		expect(css).toMatch(
			/@media \(hover: none\), \(pointer: coarse\) \{\s*\.asst-rb \{\s*padding-right: 32px;/,
		);
	});

	it("has no disabled rule for the menu button: Delete is disabled inside the menu, not on the button", () => {
		expect(css).not.toContain(".asst-rx:disabled");
	});
});

describe("the chat list's row menu", () => {
	it("has no delete button on the row, only the menu", () => {
		setup();
		expect(
			screen.queryByRole("button", { name: "Delete chat Disk check" }),
		).toBeNull();
		expect(
			screen.getByRole("button", { name: "Actions for Disk check" }),
		).toBeTruthy();
	});

	it("opens with a click and offers Export as Markdown and Delete", async () => {
		const user = userEvent.setup();
		setup();
		await user.click(
			screen.getByRole("button", { name: "Actions for Disk check" }),
		);
		expect(
			await screen.findByRole("menuitem", { name: /Export as Markdown/ }),
		).toBeTruthy();
		expect(screen.getByRole("menuitem", { name: /Delete/ })).toBeTruthy();
	});

	it("works from the keyboard: Enter opens it, the arrows move between its items, and Enter on Export exports that chat", async () => {
		const user = userEvent.setup();
		const props = setup();
		const trigger = screen.getByRole("button", {
			name: "Actions for Disk check",
		});
		trigger.focus();
		await user.keyboard("{Enter}");
		const exportItem = await screen.findByRole("menuitem", {
			name: /Export as Markdown/,
		});
		const del = screen.getByRole("menuitem", { name: /Delete/ });
		// Opened from the keyboard, the menu puts focus on its first item.
		await waitFor(() => expect(document.activeElement).toBe(exportItem));
		await user.keyboard("{ArrowDown}");
		expect(document.activeElement).toBe(del);
		await user.keyboard("{ArrowUp}");
		expect(document.activeElement).toBe(exportItem);
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(props.onExport).toHaveBeenCalledWith(
				expect.objectContaining({ id: "c1", title: "Disk check" }),
			),
		);
	});

	it("Delete asks first, and only the confirmation deletes the chat", async () => {
		const user = userEvent.setup();
		const props = setup();
		await user.click(
			screen.getByRole("button", { name: "Actions for Disk check" }),
		);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		expect(await screen.findByText("Delete this chat?")).toBeTruthy();
		expect(props.onDelete).not.toHaveBeenCalled();
		await user.click(screen.getByRole("button", { name: "Delete chat" }));
		expect(props.onDelete).toHaveBeenCalledWith("c1");
	});

	it("Delete is off while the chat's run holds the console", async () => {
		const user = userEvent.setup();
		setup({ owner: "c1" });
		await user.click(
			screen.getByRole("button", { name: "Actions for Disk check" }),
		);
		const del = await screen.findByRole("menuitem", { name: /Delete/ });
		expect(del.getAttribute("aria-disabled")).toBe("true");
	});

	it("on a phone the menu is a sheet with the same two actions", async () => {
		const user = userEvent.setup();
		mockViewport(false);
		setup();
		await user.click(
			screen.getByRole("button", { name: "Actions for Disk check" }),
		);
		expect(
			await screen.findByRole("button", { name: /Export as Markdown/ }),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: /Delete/ })).toBeTruthy();
	});
});

describe("the list before it is known", () => {
	const rail = (extra: {
		loaded?: boolean;
		listError?: boolean;
		onRetry?: () => void;
	}) =>
		render(
			<ChatRail
				chats={[]}
				activeId={null}
				slot={{ owner: null, state: "idle" }}
				slim={false}
				now={NOW}
				monthMicros={0}
				warnMonthUsd={100}
				pane={null}
				onOpen={vi.fn()}
				onNew={vi.fn()}
				onDelete={vi.fn(async () => {})}
				onExport={vi.fn(async () => {})}
				onPane={vi.fn()}
				{...extra}
			/>,
		);

	it("shows a skeleton, not 'No chats yet', until the list was read", () => {
		rail({ loaded: false });
		expect(screen.getByRole("status").textContent).toBe("Loading…");
		expect(screen.queryByText("No chats yet.")).toBeNull();
	});

	it("says it could not be loaded and offers Try again", async () => {
		const user = userEvent.setup();
		const onRetry = vi.fn();
		rail({ loaded: false, listError: true, onRetry });
		expect((await screen.findByRole("alert")).textContent).toContain(
			"could not be loaded",
		);
		await user.click(screen.getByRole("button", { name: "Try again" }));
		expect(onRetry).toHaveBeenCalled();
	});

	it("names an untitled chat, apart from the New chat button, and the footer says Assistant settings", () => {
		render(
			<ChatRail
				chats={[chat("c9", "")]}
				activeId={null}
				slot={{ owner: null, state: "idle" }}
				slim={false}
				now={NOW}
				monthMicros={0}
				warnMonthUsd={100}
				pane={null}
				onOpen={vi.fn()}
				onNew={vi.fn()}
				onDelete={vi.fn(async () => {})}
				onExport={vi.fn(async () => {})}
				onPane={vi.fn()}
			/>,
		);
		expect(screen.getAllByRole("button", { name: "New chat" })).toHaveLength(1);
		expect(screen.getByRole("button", { name: "Untitled chat" })).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Assistant settings" }),
		).toBeTruthy();
	});
});

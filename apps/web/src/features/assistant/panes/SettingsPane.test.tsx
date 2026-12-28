import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { AssistantApiContext } from "../api";
import { FakeAssistantServer } from "../fake-api";
import { RulesPane } from "./RulesPane";
import { SettingsPane } from "./SettingsPane";

const saveSettings = vi.hoisted(() => vi.fn());

// The server calls of the pane (the key, the settings write) are not under test: the pane's words are.
vi.mock("./data", () => ({
	useKeyStatus: () => ({ data: undefined }),
	useKeyMutations: () => ({
		save: { mutateAsync: vi.fn(), isPending: false },
		remove: { mutateAsync: vi.fn(), isPending: false },
	}),
	useSettingsSave: () => ({ mutateAsync: saveSettings, isPending: false }),
}));

function open() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<AssistantApiContext.Provider value={new FakeAssistantServer()}>
				<SettingsPane onAllChatsDeleted={() => {}} />
			</AssistantApiContext.Provider>
		</QueryClientProvider>,
	);
}

describe("the Settings pane's words about where a chat changes its model and level", () => {
	it("says the model and the level change from the composer, where the controls are", async () => {
		open();
		expect(
			await screen.findByText(
				/Each chat can switch its own model from the composer\./,
			),
		).toBeTruthy();
		expect(
			screen.getByText("Each chat can change its own level from the composer."),
		).toBeTruthy();
	});

	it("no longer sends the owner to a header that has neither control", () => {
		const { container } = open();
		expect(container.textContent).not.toMatch(/from the (chat )?header/);
	});
});

describe("a saved model the page does not know", () => {
	it("is shown as itself, not as the first model of the list, and can be chosen again", async () => {
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AssistantApiContext.Provider
					value={
						new FakeAssistantServer({
							settings: { defaultModel: "claude-later-1" as never },
						})
					}
				>
					<SettingsPane onAllChatsDeleted={() => {}} />
				</AssistantApiContext.Provider>
			</QueryClientProvider>,
		);
		const select = screen.getByRole<HTMLSelectElement>("combobox", {
			name: "Default model",
		});
		await screen.findByRole("option", { name: "claude-later-1" });
		expect(select.value).toBe("claude-later-1");
		await user.selectOptions(select, "claude-sonnet-5-6");
		await user.selectOptions(select, "claude-later-1");
		expect(select.value).toBe("claude-later-1");
	});
});

describe("house rules typed while a save runs", () => {
	it("stay in the box, without a notice about that save", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		saveSettings.mockImplementationOnce(
			() =>
				new Promise<void>((resolve) => {
					finish = resolve;
				}),
		);
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AssistantApiContext.Provider value={new FakeAssistantServer()}>
					<RulesPane />
				</AssistantApiContext.Provider>
			</QueryClientProvider>,
		);
		const box = (await screen.findByLabelText(
			"House rules",
		)) as HTMLTextAreaElement;
		await user.clear(box);
		await user.type(box, "one");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.type(box, " two");
		await act(async () => finish());
		expect(box.value).toBe("one two");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});
});

describe("the panes' unsaved text on the phone", () => {
	it.each([
		["House rules", () => <RulesPane />],
		[
			"Maximum steps per run",
			() => <SettingsPane onAllChatsDeleted={() => {}} />,
		],
	])("%s keeps the app mounted", async (label, pane) => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<AssistantApiContext.Provider value={new FakeAssistantServer()}>
					<Kept>{pane()}</Kept>
				</AssistantApiContext.Provider>
			</QueryClientProvider>,
		);
		const input = await screen.findByLabelText(label);
		expect(held()).toBe(false);
		await user.type(input, "1");
		expect(held()).toBe(true);
	});
});

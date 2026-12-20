import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AssistantApiContext } from "../api";
import { FakeAssistantServer } from "../fake-api";
import { SettingsPane } from "./SettingsPane";

// The server calls of the pane (the key, the settings write) are not under test: the pane's words are.
vi.mock("./data", () => ({
	useKeyStatus: () => ({ data: undefined }),
	useKeyMutations: () => ({
		save: { mutateAsync: vi.fn(), isPending: false },
		remove: { mutateAsync: vi.fn(), isPending: false },
	}),
	useSettingsSave: () => ({ mutateAsync: vi.fn(), isPending: false }),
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

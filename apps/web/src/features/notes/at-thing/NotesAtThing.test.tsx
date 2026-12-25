import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { NotesApiContext, trpcNotesApi } from "../queries";
import { NotesAtThing } from "./NotesAtThing";

const go = vi.fn();
vi.mock("@/components/shell/nav", () => ({ useGo: () => go }));

function show(naming: () => Promise<unknown>) {
	const asked = vi.fn(naming);
	const view = render(
		<QueryClientProvider client={new QueryClient()}>
			<NotesApiContext.Provider
				value={{ ...trpcNotesApi, mentions: { naming: asked as never } }}
			>
				<NotesAtThing id="stack-1" kind="stack" />
			</NotesApiContext.Provider>
		</QueryClientProvider>,
	);
	return { asked, view };
}

it("lists the pages that name the thing and opens them", async () => {
	const { asked } = show(async () => ({
		reading: false,
		pages: [
			{
				id: "aaaaaaaaaaaa",
				title: "Runbook",
				folder: "Home",
				snippet: "restart <photos>",
				updatedAt: 1,
			},
		],
	}));
	fireEvent.click(await screen.findByRole("button", { name: /Runbook/ }));
	expect(go).toHaveBeenCalledWith("/notes/aaaaaaaaaaaa");
	expect(screen.getByText("Home · “restart <photos>”")).toBeTruthy();
	expect(screen.getByText("Notes that mention this stack.")).toBeTruthy();
	expect(asked).toHaveBeenCalledWith({ kind: "stack", ref: "stack-1" });
});

it.each([
	["nothing names it", async () => ({ pages: [], reading: false })],
	["Notes are off or closed here", async () => Promise.reject(new Error("no"))],
])("is not there when %s", async (_why, naming) => {
	const { asked, view } = show(naming);
	await waitFor(() => expect(asked).toHaveBeenCalled());
	expect(view.container.textContent).toBe("");
});

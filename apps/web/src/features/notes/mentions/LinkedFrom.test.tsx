import type { NotesNamer } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { NotesApiContext, trpcNotesApi } from "../queries";
import { LinkedFrom } from "./LinkedFrom";

const namer = (id: string, title: string): NotesNamer => ({
	id,
	title,
	folder: "Home",
	snippet: "see it",
	updatedAt: 1,
});

function show(pages: NotesNamer[], reading = false) {
	const naming = vi.fn(async () => ({ pages, reading }));
	const open = vi.fn();
	const view = render(
		<QueryClientProvider client={new QueryClient()}>
			<NotesApiContext.Provider
				value={{ ...trpcNotesApi, mentions: { naming } }}
			>
				<LinkedFrom onOpen={open} pageId="aaaaaaaaaaaa" />
			</NotesApiContext.Provider>
		</QueryClientProvider>,
	);
	return { naming, open, view };
}

it("lists the pages that name this one and opens them", async () => {
	const { naming, open } = show([
		namer("bbbbbbbbbbbb", "Builds"),
		namer("cccccccccccc", "<b>x</b>"),
	]);
	fireEvent.click(await screen.findByRole("button", { name: /Builds/ }));
	expect(open).toHaveBeenCalledWith("bbbbbbbbbbbb");
	expect(screen.getByRole("navigation", { name: "Linked from" })).toBeTruthy();
	expect(screen.getByText("<b>x</b>")).toBeTruthy();
	expect(naming).toHaveBeenCalledWith({ kind: "page", ref: "aaaaaaaaaaaa" });
});

it("is not there when nothing names the page", async () => {
	const { naming, view } = show([]);
	await waitFor(() => expect(naming).toHaveBeenCalled());
	expect(view.container.textContent).toBe("");
});

it("says that the pages are still being read", async () => {
	show([], true);
	expect(await screen.findByText(/still being read/)).toBeTruthy();
});

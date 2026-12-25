import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { PageHistory } from "./History";
import { change, pageView, paragraph } from "./test-fixtures";

const api = vi.hoisted(() => ({
	memory: {
		pages: {
			history: { query: vi.fn() },
			restoreVersion: { mutate: vi.fn() },
			showAgain: { mutate: vi.fn() },
			remove: { mutate: vi.fn() },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
const toast = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", () => ({ useToast: () => toast }));

const open = () =>
	render(
		<QueryClientProvider client={new QueryClient()}>
			<PageHistory page="pg" onClose={() => {}} />
		</QueryClientProvider>,
	);
const press = async (name: string) =>
	fireEvent.click(await screen.findByRole("button", { name }));

const CANNOT =
	"neod cannot show this text again: what it rested on no longer holds.";

beforeEach(() => vi.clearAllMocks());

describe("the history of a page", () => {
	test("takes a paragraph off the page only after it was asked once", async () => {
		api.memory.pages.history.query.mockResolvedValue([
			change({ current: true }),
		]);
		api.memory.pages.remove.mutate.mockResolvedValue(
			pageView({ paragraphs: [] }),
		);
		open();
		await press("Delete");
		expect(api.memory.pages.remove.mutate).not.toHaveBeenCalled();
		await press("Take it off");
		await waitFor(() =>
			expect(api.memory.pages.remove.mutate).toHaveBeenCalledWith({
				paragraph: "par-a",
			}),
		);
	});

	test("shows again what the owner removed, and says so only when it is there", async () => {
		api.memory.pages.history.query.mockResolvedValue([
			change({ gone: { by: "you", how: "removed", at: 1 } }),
		]);
		api.memory.pages.showAgain.mutate.mockResolvedValue(
			pageView({ paragraphs: [paragraph({ id: "par-a" })] }),
		);
		open();
		await press("Removed by you: show again");
		await waitFor(() => expect(toast).toHaveBeenCalledWith("Shown again"));
	});

	test("does not claim success where the paragraph did not come back", async () => {
		api.memory.pages.history.query.mockResolvedValue([
			change({ gone: { by: "neod", how: "removed", at: 1 } }),
		]);
		api.memory.pages.restoreVersion.mutate.mockResolvedValue(
			pageView({ paragraphs: [] }),
		);
		open();
		await press("Go back to this version");
		expect(await screen.findByText(CANNOT)).toBeTruthy();
		expect(toast).not.toHaveBeenCalled();
	});

	test("shows a wording as characters, never as markup", async () => {
		const words = '<img src=x onerror="alert(1)">';
		api.memory.pages.history.query.mockResolvedValue([
			change({ text: words, current: true }),
		]);
		const { container } = open();
		await screen.findByRole("button", { name: "Delete" });
		expect(container.querySelector("img")).toBeNull();
		expect(container.querySelector("ins")?.textContent).toBe(words);
	});
});

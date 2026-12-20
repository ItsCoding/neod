import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { DropListener } from "./DropListener";
import { resetTransfers } from "./transfers";

const api = vi.hoisted(() => ({
	drop: {
		me: { mutate: vi.fn() },
		watch: { subscribe: vi.fn() },
		items: { addText: { mutate: vi.fn() } },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const store = vi.hoisted(() => ({
	readShare: vi.fn(),
	deleteShare: vi.fn(),
	purgeOldShares: vi.fn(),
}));
vi.mock("./share-store", () => store);

const KEY = "0123456789abcdef0123456789abcdef";
const fetchFn = vi.fn();

const entry = (over: Record<string, unknown> = {}) => ({
	at: Date.now(),
	title: "",
	text: "a shared note",
	url: "",
	files: [
		{ name: "plan.pdf", type: "application/pdf", blob: new Blob(["pdf"]) },
	],
	...over,
});

function mount() {
	return render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<DropListener />
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.resetAllMocks();
	resetTransfers();
	sessionStorage.clear();
	vi.stubGlobal("fetch", fetchFn);
	fetchFn.mockResolvedValue(new Response("{}", { status: 500 }));
	api.drop.me.mutate.mockResolvedValue({ id: "d1", name: "Mac" });
	api.drop.watch.subscribe.mockReturnValue({ unsubscribe: () => {} });
	api.drop.items.addText.mutate.mockResolvedValue({});
	store.purgeOldShares.mockResolvedValue(undefined);
	store.deleteShare.mockResolvedValue(undefined);
});

describe("a share posted to /drop/share", () => {
	it("is shown first and uploads nothing until the owner says Keep", async () => {
		sessionStorage.setItem("neo.drop.share", KEY);
		store.readShare.mockResolvedValue(entry());
		mount();
		expect(
			await screen.findByRole("dialog", {
				name: "Keep 2 shared items in Drop?",
			}),
		).toBeTruthy();
		expect(screen.getByText("plan.pdf")).toBeTruthy();
		expect(screen.getByText("a shared note")).toBeTruthy();
		// a moment later, still nothing went anywhere
		await new Promise((r) => setTimeout(r, 50));
		expect(fetchFn).not.toHaveBeenCalled();
		expect(api.drop.items.addText.mutate).not.toHaveBeenCalled();
		expect(store.deleteShare).not.toHaveBeenCalled();
	});

	it("Discard deletes the entry and uploads nothing", async () => {
		sessionStorage.setItem("neo.drop.share", KEY);
		store.readShare.mockResolvedValue(entry());
		const user = userEvent.setup();
		mount();
		await user.click(await screen.findByRole("button", { name: "Discard" }));
		await waitFor(() => expect(store.deleteShare).toHaveBeenCalledWith(KEY));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(fetchFn).not.toHaveBeenCalled();
		expect(api.drop.items.addText.mutate).not.toHaveBeenCalled();
		expect(sessionStorage.getItem("neo.drop.share")).toBeNull();
	});

	it("closing the card with Escape is Discard", async () => {
		sessionStorage.setItem("neo.drop.share", KEY);
		store.readShare.mockResolvedValue(entry());
		const user = userEvent.setup();
		mount();
		await screen.findByRole("dialog");
		await user.keyboard("{Escape}");
		await waitFor(() => expect(store.deleteShare).toHaveBeenCalledWith(KEY));
		expect(fetchFn).not.toHaveBeenCalled();
	});

	it("Keep keeps the text, uploads the file, deletes the entry and says how many", async () => {
		sessionStorage.setItem("neo.drop.share", KEY);
		store.readShare.mockResolvedValue(entry({ files: [] }));
		const user = userEvent.setup();
		mount();
		await user.click(await screen.findByRole("button", { name: "Keep" }));
		await waitFor(() =>
			expect(api.drop.items.addText.mutate).toHaveBeenCalledWith({
				text: "a shared note",
			}),
		);
		await waitFor(() => expect(store.deleteShare).toHaveBeenCalledWith(KEY));
		expect(await screen.findByText("Shared 1 item")).toBeTruthy();
	});

	it("Keep starts the upload of a file through the signed-in client", async () => {
		sessionStorage.setItem("neo.drop.share", KEY);
		store.readShare.mockResolvedValue(entry({ text: "" }));
		const user = userEvent.setup();
		mount();
		await user.click(await screen.findByRole("button", { name: "Keep" }));
		await waitFor(() => expect(fetchFn).toHaveBeenCalled());
		expect(fetchFn.mock.calls[0]?.[0]).toBe("/api/drop/upload/begin");
		resetTransfers();
	});

	it("purges old entries on every start, with or without a share", async () => {
		mount();
		await waitFor(() => expect(store.purgeOldShares).toHaveBeenCalledTimes(1));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(store.readShare).not.toHaveBeenCalled();
	});

	it("an entry that is already gone shows nothing", async () => {
		sessionStorage.setItem("neo.drop.share", KEY);
		store.readShare.mockResolvedValue(undefined);
		mount();
		await waitFor(() => expect(store.readShare).toHaveBeenCalled());
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(sessionStorage.getItem("neo.drop.share")).toBeNull();
	});
});

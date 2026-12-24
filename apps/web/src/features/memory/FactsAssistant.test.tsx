import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { trpcError } from "@/test/errors";
import { fact } from "./facts-fixtures";
import { KeptInMemory, RememberedCard, rememberedFact } from "./in-assistant";
import { type Api, makeApi } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const show = (ui: ReactNode) =>
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ToastProvider>{ui}</ToastProvider>
		</QueryClientProvider>,
	);

beforeEach(() => {
	vi.resetAllMocks();
	Object.assign(api, makeApi());
});

describe("the Assistant's memory pane", () => {
	test("says that its notes are kept in Memory", async () => {
		api.features.list.query.mockResolvedValue(["memory"]);
		show(<KeptInMemory />);
		expect(await screen.findByText("Kept in Memory")).toBeTruthy();
		expect(
			screen.getByRole("link", { name: "Open in Memory" }).getAttribute("href"),
		).toBe("/memory/facts");
	});

	test("says nothing with Memory off", async () => {
		api.features.list.query.mockResolvedValue(["home"]);
		const { container } = show(<KeptInMemory />);
		await waitFor(() => expect(api.features.list.query).toHaveBeenCalled());
		expect(container.textContent).not.toContain("Kept in Memory");
	});
});

describe("what the Assistant just remembered", () => {
	test("shows the fact as text and can take it back", async () => {
		api.memory.facts.get.query.mockResolvedValue({
			fact: fact({ text: "The NAS <b>sleeps</b>.", project: null }),
			history: [],
		});
		api.memory.facts.delete.mutate.mockResolvedValue(undefined);
		const { container } = show(
			<RememberedCard id="f-hosts" fallback={<p>tool line</p>} />,
		);
		expect(await screen.findByText("Remembered in Memory")).toBeTruthy();
		expect(screen.getByText("You said")).toBeTruthy();
		expect(container.querySelector("b b")).toBeNull();
		expect(container.textContent).toContain("The NAS <b>sleeps</b>.");
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(api.memory.facts.delete.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts"],
			}),
		);
	});

	test("a fact that is gone leaves the plain tool line", async () => {
		api.memory.facts.get.query.mockRejectedValue(
			trpcError("Not found", "NOT_FOUND"),
		);
		show(<RememberedCard id="f-gone" fallback={<p>tool line</p>} />);
		expect(await screen.findByText("tool line")).toBeTruthy();
	});

	test("only a result that names a fact makes the card", () => {
		expect(rememberedFact({ factId: "f-1" })).toBe("f-1");
		expect(rememberedFact({ text: "Remembered (abc)." })).toBeNull();
		expect(rememberedFact("f-1")).toBeNull();
		expect(rememberedFact(null)).toBeNull();
	});
});

import { fencedMemory } from "@neo/shared";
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
		expect(await screen.findByText("You said")).toBeTruthy();
		expect(container.querySelector("b b")).toBeNull();
		expect(container.textContent).toContain("The NAS <b>sleeps</b>.");
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(api.memory.facts.delete.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts"],
			}),
		);
	});

	test("says that a sentence is not confirmed, and Undo brings back exactly what was there", async () => {
		api.memory.facts.get.query.mockResolvedValue({
			fact: fact({ text: "The NAS sleeps at night.", replaces: "f-old" }),
			history: [
				fact({ id: "f-old", text: "The NAS never sleeps.", state: "replaced" }),
			],
		});
		api.memory.facts.restore.mutate.mockResolvedValue(undefined);
		api.memory.facts.delete.mutate.mockResolvedValue(undefined);
		show(<RememberedCard id="f-hosts" fallback={<p>tool line</p>} />);
		expect(
			await screen.findByText(
				"Claude gets this as background until you confirm it.",
			),
		).toBeTruthy();
		expect(
			screen.getByText("In place of “The NAS never sleeps.”"),
		).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Undo" }));
		await waitFor(() =>
			expect(api.memory.facts.delete.mutate).toHaveBeenCalledWith({
				ids: ["f-hosts"],
			}),
		);
		expect(api.memory.facts.restore.mutate).toHaveBeenCalledWith({
			id: "f-old",
		});
	});

	// the plain line stood there until the fact was read, and longer when that call shared its batch with a slow one
	test("is the card while the fact is still being read, never the plain line first", () => {
		api.memory.facts.get.query.mockReturnValue(new Promise(() => {}));
		show(<RememberedCard id="f-hosts" fallback={<p>tool line</p>} />);
		expect(screen.getByText("Remembered in Memory")).toBeTruthy();
		expect(screen.queryByText("tool line")).toBeNull();
		expect(
			screen.getByRole("link", { name: "Open" }).getAttribute("href"),
		).toBe("/memory/facts/f-hosts");
		expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
	});

	test("a fact that is gone leaves the plain tool line", async () => {
		api.memory.facts.get.query.mockRejectedValue(
			trpcError("Not found", "NOT_FOUND"),
		);
		show(<RememberedCard id="f-gone" fallback={<p>tool line</p>} />);
		expect(await screen.findByText("tool line")).toBeTruthy();
	});

	test("only a fact that was made now gets the card, so Undo never takes an older one", () => {
		// what `memory_remember` answers: neod's sentence inside its fence
		const said = (line: string) => ({
			text: fencedMemory("tag", ["p-1"], [line]),
		});
		expect(rememberedFact(said("Remembered (fact f-1)."))).toBe("f-1");
		expect(
			rememberedFact(
				said(
					"Kept (fact f-2), beside a fact it speaks against and cannot replace.",
				),
			),
		).toBe("f-2");
		expect(
			rememberedFact(said("neod knew that already (fact f-3).")),
		).toBeNull();
		expect(
			rememberedFact(said("Not stored: the owner marked this as wrong.")),
		).toBeNull();
		// the notes, with Memory off
		expect(rememberedFact({ text: "Remembered (abc12345)." })).toBeNull();
		expect(rememberedFact("Remembered (fact f-1).")).toBeNull();
		expect(rememberedFact(null)).toBeNull();
	});
});

import type { MachineDetail } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { machine } from "@/features/machines/test-fixtures";
import { MachineColourCard } from "./MachineColourCard";

const mocks = vi.hoisted(() => ({ set: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: async () => [] } },
		look: { custom: { list: { query: async () => [] } } },
		machines: { colour: { set: { mutate: mocks.set } } },
	},
}));

const web = machine({ name: "web01" }) as MachineDetail;

// The card with room for the swatches saves at once: each save is a row in the audit log, so one choice is one save.
beforeEach(() => {
	mocks.set
		.mockReset()
		.mockImplementation(async ({ color }) => ({ ...web, color }));
});

function card() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<MachineColourCard m={web} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, user: userEvent.setup() };
}

const radio = (name: string) =>
	screen.getByRole("radio", { name }) as HTMLInputElement;
const saved = (color: string) => ({ id: web.id, color });

describe("a machine's colour on its Overview", () => {
	it("saves a click right away", async () => {
		const { user } = card();
		await user.click(radio("Teal"));
		await waitFor(() => expect(mocks.set).toHaveBeenCalledWith(saved("teal")));
		expect(mocks.set).toHaveBeenCalledTimes(1);
	});

	it("saves once for a walk with the arrow keys, when the swatches are left", async () => {
		const { user } = card();
		radio("Like its box").focus();
		await user.keyboard("{ArrowRight}{ArrowRight}{ArrowRight}");
		expect(radio("Pink").checked).toBe(true);
		expect(mocks.set).not.toHaveBeenCalled();
		await user.tab();
		await waitFor(() => expect(mocks.set).toHaveBeenCalledWith(saved("pink")));
		expect(mocks.set).toHaveBeenCalledTimes(1);
	});

	it.each(["{Enter}", " "])(
		"takes the walked-to colour with %j",
		async (key) => {
			const { user } = card();
			radio("Like its box").focus();
			await user.keyboard("{ArrowRight}{ArrowRight}");
			await user.keyboard(key);
			await waitFor(() =>
				expect(mocks.set).toHaveBeenCalledWith(saved("rose")),
			);
			await user.tab();
			expect(mocks.set).toHaveBeenCalledTimes(1);
		},
	);

	it("saves nothing for a walk back to where it started", async () => {
		const { user } = card();
		radio("Like its box").focus();
		await user.keyboard("{ArrowRight}{ArrowLeft}");
		await user.tab();
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("saves what was walked to when the page is left without leaving the swatches", async () => {
		const { user, unmount } = card();
		radio("Like its box").focus();
		await user.keyboard("{ArrowRight}");
		expect(mocks.set).not.toHaveBeenCalled();
		unmount();
		await waitFor(() => expect(mocks.set).toHaveBeenCalledWith(saved("red")));
		expect(mocks.set).toHaveBeenCalledTimes(1);
	});
});

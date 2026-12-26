import { CONFIRM_MESSAGE } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	get: vi.fn(),
	set: vi.fn(),
	requestConfirm: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		claudeBridge: {
			commands: { get: { query: api.get }, set: { mutate: api.set } },
		},
	},
}));
vi.mock("@/features/auth/ConfirmDialog", async () => {
	const { isConfirmRequired } = await import("@/lib/errors");
	class ConfirmCancelledError extends Error {}
	return {
		ConfirmCancelledError,
		useRetryAfterConfirm:
			() => async (run: () => Promise<unknown>, options: unknown) => {
				try {
					return await run();
				} catch (cause) {
					if (!isConfirmRequired(cause)) throw cause;
					await api.requestConfirm(options);
					return run();
				}
			},
	};
});

import { keptApp } from "@/test/kept-app";
import { commandProblem, OwnerCommands } from "./OwnerCommands";

const SAFE = ["usage", "cost", "context", "model", "compact", "clear"];
const BLOCKED = [
	"exit",
	"quit",
	"logout",
	"login",
	"config",
	"plugin",
	"reload-plugins",
];

function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<OwnerCommands labels={{ host: "This machine" }} />
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	for (const fn of Object.values(api)) fn.mockReset();
	api.get.mockResolvedValue({ commands: [], safe: SAFE, blocked: BLOCKED });
});
afterEach(cleanup);

describe("OwnerCommands", () => {
	it("shows the safe and the blocked lists", async () => {
		mount();
		expect(await screen.findByText(/Always allowed:/)).toBeTruthy();
		expect(screen.getByText(/\/usage \/cost/)).toBeTruthy();
		expect(screen.getByText(/Never from the chat:/).textContent).toContain(
			"/reload-plugins",
		);
	});

	it("keeps its phone app mounted while the list is changed and not saved", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		render(
			<Kept>
				<QueryClientProvider client={new QueryClient()}>
					<OwnerCommands labels={{ host: "This machine" }} />
				</QueryClientProvider>
			</Kept>,
		);
		await user.type(await screen.findByLabelText("Command name"), "forecast");
		expect(held()).toBe(false);
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(held()).toBe(true);
	});

	it("adds forecast and saves it through the confirmation, then lists the machines", async () => {
		const user = userEvent.setup();
		api.set
			.mockRejectedValueOnce(
				new TRPCClientError(CONFIRM_MESSAGE, {
					result: {
						error: {
							message: CONFIRM_MESSAGE,
							code: -32603,
							data: { neoCode: "FORBIDDEN" },
						},
					} as never,
				}),
			)
			.mockResolvedValueOnce({
				commands: ["forecast"],
				machines: { host: "configured", box: "unreachable", vm2: "failed" },
			});
		api.requestConfirm.mockResolvedValue(undefined);
		mount();
		await user.type(await screen.findByLabelText("Command name"), "/forecast");
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(screen.getByText("/forecast")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(api.set).toHaveBeenCalledTimes(2));
		expect(api.set).toHaveBeenCalledWith({ commands: ["forecast"] });
		expect(api.requestConfirm).toHaveBeenCalledWith({
			summary: ["Change which commands the chat may run in Claude Code"],
		});
		expect(await screen.findByText("This machine: Updated")).toBeTruthy();
		expect(
			screen.getByText("box: Not reachable: updated next time it is installed"),
		).toBeTruthy();
		expect(screen.getByText("vm2: Failed")).toBeTruthy();
		// saved: nothing left to save
		expect(
			(screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("an invalid name cannot be added and says why", async () => {
		const user = userEvent.setup();
		mount();
		const input = await screen.findByLabelText("Command name");
		await user.type(input, "Bad Name");
		expect(screen.getByText(/lower case letters/)).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Add" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		await user.clear(input);
		await user.type(input, "exit");
		expect(
			screen.getByText("That command can only be run in the terminal."),
		).toBeTruthy();
		await user.clear(input);
		await user.type(input, "usage");
		expect(screen.getByText("That command is always allowed.")).toBeTruthy();
	});

	it("keeps a command added while the save ran, without a notice about that save", async () => {
		const user = userEvent.setup();
		let finish: () => void = () => {};
		api.set.mockImplementationOnce(
			({ commands }: { commands: string[] }) =>
				new Promise((resolve) => {
					finish = () => resolve({ commands, machines: {} });
				}),
		);
		mount();
		const input = await screen.findByLabelText("Command name");
		await user.type(input, "forecast");
		await user.click(screen.getByRole("button", { name: "Add" }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await user.type(input, "later");
		await user.click(screen.getByRole("button", { name: "Add" }));
		await act(async () => finish());
		expect(screen.getByText("/later")).toBeTruthy();
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		expect(
			(screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
				.disabled,
		).toBe(false);
	});

	it("shows the server's refusal when saving fails", async () => {
		const user = userEvent.setup();
		api.get.mockResolvedValue({
			commands: ["a"],
			safe: SAFE,
			blocked: BLOCKED,
		});
		api.set.mockRejectedValue(new Error("Nothing was saved."));
		mount();
		await user.click(
			await screen.findByRole("button", { name: "Stop allowing /a" }),
		);
		await user.click(screen.getByRole("button", { name: "Save" }));
		expect((await screen.findByRole("alert")).textContent).toBe(
			"Nothing was saved.",
		);
	});
});

describe("commandProblem", () => {
	it("refuses the blocked names however separated, and the mod's own commands", () => {
		for (const name of ["log-out", "reload_plugins", "neo-status", "neo:pause"])
			expect(commandProblem(name, [], SAFE, BLOCKED), name).toMatch(
				/only be run in the terminal/,
			);
		expect(commandProblem("neon", [], SAFE, BLOCKED)).toBeNull();
	});
	it("judges a name against the lists", () => {
		expect(commandProblem("", [], SAFE, BLOCKED)).toBeNull();
		expect(commandProblem("forecast", [], SAFE, BLOCKED)).toBeNull();
		expect(commandProblem("forecast", ["forecast"], SAFE, BLOCKED)).toMatch(
			/already/,
		);
		expect(commandProblem("fc:run", [], SAFE, BLOCKED)).toBeNull();
		expect(
			commandProblem(
				"x",
				Array.from({ length: 50 }, (_, i) => `c${i}`),
				SAFE,
				BLOCKED,
			),
		).toMatch(/at most 50/);
	});
});

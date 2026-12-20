import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { DeleteStackDialog } from "./DeleteStackDialog";

const mocks = vi.hoisted(() => ({
	del: vi.fn(),
	jobWatch: vi.fn(),
	logTail: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: { delete: { mutate: mocks.del } },
		jobs: {
			watch: { subscribe: mocks.jobWatch },
			logTail: { subscribe: mocks.logTail },
		},
	},
}));

function renderDialog(
	source: "inline" | "directory" | "git",
	ownFolder?: boolean,
) {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<DeleteStackDialog
					name="app"
					source={source}
					ownFolder={ownFolder}
					open
					onOpenChange={() => {}}
					onDeleted={() => {}}
				/>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.del.mockReset().mockResolvedValue({ jobId: "job-1" });
	mocks.jobWatch.mockReset().mockReturnValue({ unsubscribe: () => {} });
	mocks.logTail.mockReset().mockReturnValue({ unsubscribe: () => {} });
});

const tick = () =>
	screen.queryByRole("checkbox", { name: /Also delete the project folder/ });
async function confirmDelete(user: ReturnType<typeof userEvent.setup>) {
	await user.type(screen.getByLabelText(/Type/), "app");
	await user.click(screen.getByRole("button", { name: "Delete stack" }));
	await waitFor(() => expect(mocks.del).toHaveBeenCalledTimes(1));
	return mocks.del.mock.calls[0]?.[0] as { removeProjectDir: boolean };
}

describe("DeleteStackDialog: the project folder", () => {
	it("an inline or git stack offers the tick", () => {
		renderDialog("git");
		expect(tick()).toBeTruthy();
	});

	it("a directory stack over the owner's own folder has no tick and says the folder is theirs", async () => {
		const user = userEvent.setup();
		renderDialog("directory", false);
		expect(tick()).toBeNull();
		expect(screen.getByText(/folder is yours/)).toBeTruthy();
		expect((await confirmDelete(user)).removeProjectDir).toBe(false);
	});

	it("a detached stack (a directory stack in neod's own folder) offers the tick, off by default, and says what keeping it means", async () => {
		const user = userEvent.setup();
		renderDialog("directory", true);
		expect(tick()).toBeTruthy();
		expect((tick() as HTMLInputElement).checked).toBe(false);
		expect(screen.getByText(/detached from git/)).toBeTruthy();
		expect(screen.getByText(/cannot be used for a new stack/)).toBeTruthy();
		expect((await confirmDelete(user)).removeProjectDir).toBe(false);
	});

	it("ticking it asks the server to remove the folder", async () => {
		const user = userEvent.setup();
		renderDialog("directory", true);
		await user.click(screen.getByText("Also delete the project folder"));
		expect((await confirmDelete(user)).removeProjectDir).toBe(true);
	});
});

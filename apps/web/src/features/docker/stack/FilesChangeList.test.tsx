import type { FilesDiff } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { revision } from "../test-fixtures";
import { FilesChangeList } from "./FilesChangeList";

const mocks = vi.hoisted(() => ({ diff: vi.fn(), confirm: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { stacks: { filesDiff: { query: mocks.diff } } },
}));
// the retry of a call that needs a confirmation, as ConfirmDialog gives it, with the sign-in dialog replaced by a mock
vi.mock("@/features/auth/ConfirmDialog", async () => {
	const { isConfirmRequired } = await import("@/lib/errors");
	return {
		useRetryAfterConfirm:
			() =>
			async <T,>(run: () => Promise<T>): Promise<T> => {
				try {
					return await run();
				} catch (cause) {
					if (!isConfirmRequired(cause)) throw cause;
					await mocks.confirm();
					return run();
				}
			},
	};
});

const THREE = revision({
	rev: 3,
	filesVersioned: true,
	filesChanged: {
		entries: [
			{ path: "Dockerfile", change: "A", bytes: 12 },
			{ path: "app/main.txt", change: "M", bytes: 2048 },
			{ path: "old.txt", change: "D", bytes: 0 },
		],
		total: 3,
	},
});

function renderList(rev = THREE) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<FilesChangeList name="webapp" revision={rev} />
		</QueryClientProvider>,
	);
}

const text = (over: Partial<FilesDiff> = {}): FilesDiff => ({
	path: "app/main.txt",
	change: "M",
	binary: false,
	before: { bytes: 4, text: "one\ntwo\n" },
	after: { bytes: 4, text: "one\nthree\n" },
	...over,
});

beforeEach(() => {
	vi.clearAllMocks();
	mocks.diff.mockResolvedValue(text());
});

describe("FilesChangeList", () => {
	it("shows 'Files: 3 changed' and expands to the three paths with what happened and the size", async () => {
		const user = userEvent.setup();
		renderList();
		const toggle = screen.getByRole("button", { name: "Files: 3 changed" });
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(screen.queryByText("Dockerfile")).toBeNull();
		await user.click(toggle);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		const rows = screen.getAllByRole("listitem");
		expect(rows).toHaveLength(3);
		expect(rows[0]?.textContent).toMatch(/added.*Dockerfile.*12 B/);
		expect(rows[1]?.textContent).toMatch(/changed.*app\/main\.txt.*2 kB/);
		expect(rows[2]?.textContent).toMatch(/deleted.*old\.txt/);
	});

	it("says how many more changed files are not listed", async () => {
		const user = userEvent.setup();
		renderList(
			revision({
				rev: 3,
				filesVersioned: true,
				filesChanged: {
					entries: THREE.filesChanged?.entries ?? [],
					total: 103,
				},
			}),
		);
		await user.click(
			screen.getByRole("button", { name: "Files: 103 changed" }),
		);
		expect(screen.getByText("and 100 more")).toBeTruthy();
	});

	it("opens a text diff for a path", async () => {
		const user = userEvent.setup();
		renderList();
		await user.click(screen.getByRole("button", { name: "Files: 3 changed" }));
		await user.click(screen.getByRole("button", { name: "app/main.txt" }));
		const dialog = await screen.findByRole("dialog");
		expect(mocks.diff).toHaveBeenCalledWith({
			name: "webapp",
			rev: 3,
			path: "app/main.txt",
		});
		await within(dialog).findByText("three");
		expect(dialog.querySelector(".dkr-dl2.is-add")?.textContent).toContain(
			"three",
		);
		expect(dialog.querySelector(".dkr-dl2.is-del")?.textContent).toContain(
			"two",
		);
	});

	it("shows an added file as all new lines", async () => {
		const user = userEvent.setup();
		mocks.diff.mockResolvedValue(
			text({
				path: "Dockerfile",
				change: "A",
				before: null,
				after: { bytes: 7, text: "FROM x\n" },
			}),
		);
		renderList();
		await user.click(screen.getByRole("button", { name: "Files: 3 changed" }));
		await user.click(screen.getByRole("button", { name: "Dockerfile" }));
		const dialog = await screen.findByRole("dialog");
		await within(dialog).findByText("FROM x");
		expect(dialog.querySelector(".dkr-dl2.is-del")).toBeNull();
	});

	it("shows both sizes for a binary file", async () => {
		const user = userEvent.setup();
		mocks.diff.mockResolvedValue(
			text({
				path: "logo.png",
				binary: true,
				before: { bytes: 12 * 1024, text: null },
				after: { bytes: 14 * 1024, text: null },
			}),
		);
		renderList();
		await user.click(screen.getByRole("button", { name: "Files: 3 changed" }));
		await user.click(screen.getByRole("button", { name: "app/main.txt" }));
		expect(await screen.findByText("Binary file: 12 kB → 14 kB")).toBeTruthy();
	});

	it("says a text file that is too large is not shown", async () => {
		const user = userEvent.setup();
		mocks.diff.mockResolvedValue(
			text({
				binary: false,
				before: { bytes: 3 * 1e6, text: null },
				after: { bytes: 4 * 1e6, text: null },
			}),
		);
		renderList();
		await user.click(screen.getByRole("button", { name: "Files: 3 changed" }));
		await user.click(screen.getByRole("button", { name: "app/main.txt" }));
		expect(
			await screen.findByText(/Too large to show: 3 MB → 4 MB/),
		).toBeTruthy();
	});

	it("shows the server's message when the diff cannot be read", async () => {
		const user = userEvent.setup();
		mocks.diff.mockRejectedValue(
			trpcError("That revision was pruned.", "NOT_FOUND"),
		);
		renderList();
		await user.click(screen.getByRole("button", { name: "Files: 3 changed" }));
		await user.click(screen.getByRole("button", { name: "app/main.txt" }));
		expect(await screen.findByText(/That revision was pruned\./)).toBeTruthy();
	});

	// M-4: the diff is behind the Files gate, so a login older than 12 h opens the sign-in dialog and the diff is asked again
	it("asks for the sign-in again when the server asks for a confirmation, then shows the diff", async () => {
		const user = userEvent.setup();
		mocks.confirm.mockResolvedValue(undefined);
		mocks.diff.mockRejectedValueOnce(confirmRequiredError());
		renderList();
		await user.click(screen.getByRole("button", { name: "Files: 3 changed" }));
		await user.click(screen.getByRole("button", { name: "app/main.txt" }));
		expect(await screen.findByText("three")).toBeTruthy();
		expect(mocks.confirm).toHaveBeenCalledTimes(1);
		expect(mocks.diff).toHaveBeenCalledTimes(2);
	});

	it("explains why the files were not versioned", () => {
		renderList(
			revision({
				rev: 2,
				filesVersioned: false,
				filesNote: "The files are larger than 50 MB",
			}),
		);
		expect(
			screen.getByText("Files not versioned: The files are larger than 50 MB"),
		).toBeTruthy();
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("shows nothing for a revision from before the feature", () => {
		const { container } = renderList(revision({ rev: 1 }));
		expect(container.textContent).toBe("");
	});

	it("says nothing changed when the snapshot has no changes", () => {
		renderList(
			revision({
				rev: 4,
				filesVersioned: true,
				filesChanged: { entries: [], total: 0 },
			}),
		);
		expect(screen.getByText("Files: none changed")).toBeTruthy();
	});
});

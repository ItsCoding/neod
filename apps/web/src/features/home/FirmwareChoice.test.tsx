import type { AttentionItem } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AttentionList } from "./AttentionList";

const mutate = vi.fn();
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		backups: { firmwareChoice: { mutate: (i: unknown) => mutate(i) } },
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, ...props }: { href: string }) => (
		<a href={href} {...props} />
	),
}));

const JOB = "abcdefghijkl";
const item = (back: boolean): AttentionItem => ({
	id: `restore-firmware:${JOB}`,
	level: "warn",
	title: "web runs with the UEFI and TPM state of a backup",
	detail: "A restore of web failed and its old disks are back.",
	href: "/backups/item/vm-x",
	action: { kind: "restore-firmware", jobId: JOB, machine: "web", back },
});

function shown(items: AttentionItem[]) {
	const client = new QueryClient();
	const wrap = ({ children }: { children: ReactNode }) => (
		<QueryClientProvider client={client}>{children}</QueryClientProvider>
	);
	return render(<AttentionList items={items} />, { wrapper: wrap });
}

beforeEach(() => {
	mutate.mockReset();
});

describe("the Home item of a restore whose UEFI and TPM state waits for the owner (N-2)", () => {
	it("offers Leave it as it is, and Put the old state back only where it fits", () => {
		shown([item(false)]);
		const row = screen.getByRole("listitem");
		expect(
			within(row).getByRole("button", { name: "Leave it as it is…" }),
		).toBeTruthy();
		expect(
			within(row).queryByRole("button", { name: /old state back/ }),
		).toBeNull();
	});

	it("each choice says in one sentence what it does and runs only after the machine's name is typed", async () => {
		const user = userEvent.setup();
		mutate.mockResolvedValue({ ok: true });
		shown([item(true)]);
		await user.click(
			screen.getByRole("button", { name: "Put the old state back…" }),
		);
		const dialog = screen.getByRole("dialog", {
			name: "Put the old state back?",
		});
		expect(dialog.textContent).toContain(
			"web gets the UEFI and TPM state back that it had before the restore; what it wrote to its UEFI and TPM state since is replaced (a copy stays on its box, in /var/lib/libvirt/neo-firmware).",
		);
		const go = within(dialog).getByRole("button", {
			name: "Put the old state back",
		});
		expect((go as HTMLButtonElement).disabled).toBe(true);
		await user.type(
			within(dialog).getByLabelText("Type web to confirm"),
			"web",
		);
		await user.click(go);
		expect(mutate).toHaveBeenCalledWith({
			jobId: JOB,
			choice: "back",
			confirmName: "web",
		});
		expect(screen.queryByRole("dialog")).toBeNull();

		await user.click(
			screen.getByRole("button", { name: "Leave it as it is…" }),
		);
		const leave = screen.getByRole("dialog", { name: "Leave it as it is?" });
		expect(leave.textContent).toContain(
			"web keeps the UEFI and TPM state it has now; what the restore staged and the earlier state neo kept are cleared away (a copy stays on its box, in /var/lib/libvirt/neo-firmware).",
		);
	});

	it("a refusal stays in the dialog with the server's words", async () => {
		const user = userEvent.setup();
		mutate.mockRejectedValue(new Error("Shut down web first"));
		shown([item(true)]);
		await user.click(
			screen.getByRole("button", { name: "Put the old state back…" }),
		);
		const dialog = screen.getByRole("dialog");
		await user.type(
			within(dialog).getByLabelText("Type web to confirm"),
			"web",
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Put the old state back" }),
		);
		expect(await within(dialog).findByText(/Shut down web first/)).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});
});

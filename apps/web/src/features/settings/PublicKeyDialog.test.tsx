import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { PublicKeyDialog } from "./PublicKeyDialog";

const api = vi.hoisted(() => ({
	sshKeys: {
		publicKey: { query: vi.fn() },
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const clipboard = vi.hoisted(() => ({ copyText: vi.fn() }));
vi.mock("@/lib/hooks", async (importOriginal) => ({
	...(await importOriginal<typeof import("@/lib/hooks")>()),
	copyText: clipboard.copyText,
}));

const PUBLIC =
	"ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExamplePublicKeyOnly owner@neo";

function renderDialog(onClose = vi.fn()) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<PublicKeyDialog name="default" onClose={onClose} />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { onClose };
}

beforeEach(() => {
	api.sshKeys.publicKey.query.mockReset();
	clipboard.copyText.mockReset();
	clipboard.copyText.mockResolvedValue(undefined);
});

describe("PublicKeyDialog", () => {
	it("shows the public key of the named key, asking the server for it by name", async () => {
		api.sshKeys.publicKey.query.mockResolvedValue(PUBLIC);
		renderDialog();
		expect(await screen.findByText(PUBLIC)).toBeTruthy();
		expect(api.sshKeys.publicKey.query).toHaveBeenCalledWith({
			name: "default",
		});
	});

	it("copies the public key text and says so", async () => {
		const user = userEvent.setup();
		api.sshKeys.publicKey.query.mockResolvedValue(PUBLIC);
		renderDialog();
		await screen.findByText(PUBLIC);
		await user.click(screen.getByRole("button", { name: "Copy" }));
		await waitFor(() =>
			expect(clipboard.copyText).toHaveBeenCalledWith(PUBLIC),
		);
		expect(await screen.findByText("Public key copied")).toBeTruthy();
	});

	it("a failed read says why and offers nothing to copy", async () => {
		api.sshKeys.publicKey.query.mockRejectedValue(new Error("No such key"));
		renderDialog();
		expect(
			await screen.findByText("Could not read the public key"),
		).toBeTruthy();
		expect(
			(screen.getByRole("button", { name: "Copy" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
	});

	it("closing calls onClose", async () => {
		const user = userEvent.setup();
		api.sshKeys.publicKey.query.mockResolvedValue(PUBLIC);
		const { onClose } = renderDialog();
		await screen.findByText(PUBLIC);
		await user.keyboard("{Escape}");
		expect(onClose).toHaveBeenCalled();
	});
});

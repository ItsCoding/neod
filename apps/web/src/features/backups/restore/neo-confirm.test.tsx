import type { RestoreRequest } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { setCsrfToken } from "@/lib/session";
import { confirmRequiredError } from "@/test/errors";
import { useItemActions } from "../queries";

const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() }, status: { query: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	backups: { items: { restore: { mutate: vi.fn() } } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

function Restore({ request }: { request: RestoreRequest }) {
	const { restore } = useItemActions();
	return (
		<button type="button" onClick={() => restore.mutate(request)}>
			Go
		</button>
	);
}

function renderRestore(request: RestoreRequest) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	render(
		<QueryClientProvider client={client}>
			<ConfirmProvider>
				<Restore request={request} />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
}

const NEO_IN_PLACE: RestoreRequest = {
	itemId: "neo",
	pointId: "abcd1234",
	what: { kind: "whole" },
	where: "in-place",
	confirm: "neo",
};

beforeEach(() => {
	api.backups.items.restore.mutate.mockReset();
	api.auth.confirm.mutate.mockReset();
	api.auth.status.query.mockReset();
	api.auth.status.query.mockResolvedValue({
		needsSetup: false,
		network: "lan",
		signin: { allowed: true },
		totp: false,
	});
	api.totp.status.query.mockReset();
	api.totp.status.query.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	setCsrfToken("old");
});

describe("restoring neod in place asks for the sign-in (final review I3)", () => {
	it("opens the confirm dialog that says what comes back, then runs the restore again", async () => {
		api.backups.items.restore.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({ jobId: "abcdef123456" });
		api.auth.confirm.mutate.mockResolvedValue({ csrfToken: "new" });
		renderRestore(NEO_IN_PLACE);
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Go" }));
		expect(await screen.findByText(/passkeys and API tokens/)).toBeTruthy();
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(api.backups.items.restore.mutate).toHaveBeenCalledTimes(2),
		);
		expect(api.backups.items.restore.mutate).toHaveBeenLastCalledWith(
			NEO_IN_PLACE,
		);
	});

	it("a copy of neod is not described as a replacement of its data", async () => {
		api.backups.items.restore.mutate.mockRejectedValueOnce(
			confirmRequiredError(),
		);
		api.backups.items.restore.mutate.mockResolvedValue({
			jobId: "abcdef123456",
		});
		renderRestore({ ...NEO_IN_PLACE, where: "copy" });
		const user = userEvent.setup();
		await user.click(screen.getByRole("button", { name: "Go" }));
		await screen.findByLabelText("Password");
		expect(screen.queryByText(/passkeys and API tokens/)).toBeNull();
	});
});

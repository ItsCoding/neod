import { PASSWORD_CHANGE_PASSKEY } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { PasswordCard } from "./PasswordCard";

const mocks = vi.hoisted(() => ({
	totp: vi.fn(),
	status: vi.fn(),
	change: vi.fn(),
	access: { value: null as unknown },
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		totp: { status: { query: mocks.totp } },
		auth: {
			status: { query: mocks.status },
			changePassword: { mutate: mocks.change },
		},
	},
}));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => mocks.access.value,
}));

function show() {
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ToastProvider>
				<PasswordCard />
			</ToastProvider>
		</QueryClientProvider>,
	);
	return userEvent.setup();
}
const field = (label: string) =>
	screen.getByLabelText(label) as HTMLInputElement;
const save = () =>
	screen.getByRole("button", { name: "Change password" }) as HTMLButtonElement;
const fill = async (user: ReturnType<typeof userEvent.setup>) => {
	await user.type(field("Password now"), "correct horse battery");
	await user.type(field("New password"), "staple gravel window");
	await user.type(field("New password again"), "staple gravel window");
};

beforeEach(() => {
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.status
		.mockReset()
		.mockResolvedValue({ network: "lan", passkeys: { passwordOff: false } });
	mocks.change.mockReset().mockResolvedValue({ ok: true });
	mocks.access.value = null;
});

describe("the password card", () => {
	it("sends the password now and the new one twice, then empties the fields", async () => {
		const user = show();
		expect(save().disabled).toBe(true);
		await fill(user);
		expect(field("New password").autocomplete).toBe("new-password");
		expect(screen.queryByLabelText("Code")).toBeNull();
		await user.click(save());
		expect(mocks.change).toHaveBeenCalledWith({
			currentPassword: "correct horse battery",
			newPassword: "staple gravel window",
			newPasswordAgain: "staple gravel window",
		});
		await waitFor(() => expect(field("Password now").value).toBe(""));
		expect(await screen.findByText("Password changed")).toBeTruthy();
	});

	it("asks for the code too with two-factor on", async () => {
		mocks.totp.mockResolvedValue({ enabled: true });
		const user = show();
		await screen.findByLabelText("Code");
		await fill(user);
		expect(save().disabled).toBe(true);
		await user.type(field("Code"), "123 456");
		await user.click(save());
		expect(mocks.change).toHaveBeenCalledWith(
			expect.objectContaining({ code: "123456" }),
		);
	});

	it("shows what the server says and keeps what was typed", async () => {
		mocks.change.mockRejectedValue(new Error("Wrong password."));
		const user = show();
		await fill(user);
		await user.click(save());
		expect(await screen.findByText("Wrong password.")).toBeTruthy();
		expect(field("New password").value).toBe("staple gravel window");
	});

	it("names the command where the password is switched off", async () => {
		mocks.status.mockResolvedValue({
			network: "lan",
			passkeys: { passwordOff: true },
		});
		show();
		expect(await screen.findByText(PASSWORD_CHANGE_PASSKEY)).toBeTruthy();
		expect(screen.queryByLabelText("Password now")).toBeNull();
	});

	it("says what to do at home where Settings is view only", async () => {
		mocks.access.value = { levels: { settings: "view" } };
		show();
		expect(
			screen.getByText(
				"Change it on your home network, under Settings, Sign-in security.",
			),
		).toBeTruthy();
		expect(screen.queryByLabelText("Password now")).toBeNull();
	});
});

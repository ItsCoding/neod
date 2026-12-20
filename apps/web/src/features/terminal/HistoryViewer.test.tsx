import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { ThemeProvider } from "@/lib/theme";
import { confirmRequiredError } from "@/test/errors";
import { durationText, HistoryViewer, historyText } from "./HistoryViewer";
import type { Scheme, XtermOptions } from "./xterm";

const mocks = vi.hoisted(() => ({
	history: vi.fn(),
	confirm: vi.fn(),
	totpStatus: vi.fn(),
	settingsGet: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: { confirm: { mutate: mocks.confirm } },
		totp: { status: { query: mocks.totpStatus } },
		terminal: {
			history: { query: mocks.history },
			settings: { get: { query: mocks.settingsGet } },
		},
	},
}));

const seen = vi.hoisted(() => ({
	writes: [] as string[],
	readOnly: undefined as boolean | undefined,
}));

vi.mock("@xterm/xterm", () => ({ Terminal: class {} }));
vi.mock("@xterm/addon-fit", () => ({ FitAddon: class {} }));
vi.mock("./xterm", async (importOriginal) => ({
	...(await importOriginal<typeof import("./xterm")>()),
	createXterm: (_host: HTMLElement, _options: XtermOptions) => ({
		write: (bytes: Uint8Array) =>
			seen.writes.push(new TextDecoder().decode(bytes)),
		reset: () => {
			seen.writes.length = 0;
		},
		size: () => ({ cols: 80, rows: 24 }),
		focus: () => {},
		setFont: () => {},
		setScheme: (_scheme: Scheme) => {},
		setRenderer: () => {},
		setReadOnly: (readOnly: boolean) => {
			seen.readOnly = readOnly;
		},
		dispose: () => {},
	}),
}));

const ID = "abcde12345";

function renderViewer(
	props: Partial<React.ComponentProps<typeof HistoryViewer>> = {},
) {
	const onClose = vi.fn();
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<ThemeProvider>
				<ToastProvider>
					<ConfirmProvider>
						<HistoryViewer
							sessionId={ID}
							gapMs={null}
							rows={24}
							onClose={onClose}
							{...props}
						/>
					</ConfirmProvider>
				</ToastProvider>
			</ThemeProvider>
		</QueryClientProvider>,
	);
	return { onClose };
}

beforeEach(() => {
	seen.writes = [];
	seen.readOnly = undefined;
	mocks.history.mockReset();
	mocks.confirm.mockReset();
	mocks.confirm.mockResolvedValue({ csrfToken: "fresh" });
	mocks.totpStatus.mockResolvedValue({
		enabled: false,
		recoveryCodesRemaining: 0,
	});
	mocks.settingsGet.mockReset();
	mocks.settingsGet.mockResolvedValue({
		autoDetach: false,
		autoDetachMin: 30,
		scrollbackLines: 2000,
		scheme: "auto",
		fontSize: 14,
		bell: false,
	});
	mocks.history.mockResolvedValue({
		text: "\x1b[31mred\x1b[0m\nplain",
		truncated: false,
		capturedAt: 1_700_000_000_000,
	});
});

describe("HistoryViewer", () => {
	it("requests 5000 lines when the session's scrollback is not known", async () => {
		renderViewer();
		await waitFor(() => expect(mocks.history).toHaveBeenCalled());
		expect(mocks.history).toHaveBeenCalledWith({ id: ID, lines: 5000 });
	});

	it("requests the session's scrollbackLines, bounded to what the host returns", async () => {
		renderViewer({ lines: 20_000 });
		await waitFor(() =>
			expect(mocks.history).toHaveBeenCalledWith({ id: ID, lines: 20_000 }),
		);
		cleanup();
		mocks.history.mockClear();
		renderViewer({ lines: 80_000 });
		await waitFor(() =>
			expect(mocks.history).toHaveBeenCalledWith({ id: ID, lines: 50_000 }),
		);
	});

	it("opens the sign-in dialog when the server asks for a confirmation, then asks again", async () => {
		mocks.history
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValueOnce({
				text: "after",
				truncated: false,
				capturedAt: 1_700_000_000_000,
			});
		renderViewer();
		const user = userEvent.setup();
		await user.type(await screen.findByLabelText("Password"), "pw");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(seen.writes).toEqual(["after"]));
		expect(mocks.confirm).toHaveBeenCalledWith({ password: "pw" });
		expect(mocks.history).toHaveBeenCalledTimes(2);
	});

	it("says so when the sign-in is cancelled", async () => {
		mocks.history.mockRejectedValue(confirmRequiredError());
		renderViewer();
		await userEvent
			.setup()
			.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(
			await screen.findByText("Sign in again to read the history."),
		).toBeTruthy();
		expect(mocks.history).toHaveBeenCalledOnce();
	});

	it("renders the captured ANSI text read-only, with CRLF line ends", async () => {
		renderViewer();
		await waitFor(() =>
			expect(seen.writes).toEqual(["\x1b[31mred\x1b[0m\r\nplain"]),
		);
		expect(seen.readOnly).toBe(true);
	});

	it("says when only the newest lines are shown", async () => {
		mocks.history.mockResolvedValue({
			text: "x",
			truncated: true,
			capturedAt: 1_700_000_000_000,
		});
		renderViewer();
		expect(
			await screen.findByText("Only the newest lines are shown."),
		).toBeTruthy();
	});

	it("closes from its close button", async () => {
		const { onClose } = renderViewer();
		await userEvent
			.setup()
			.click(screen.getByRole("button", { name: "Close history" }));
		expect(onClose).toHaveBeenCalledOnce();
	});
});

describe("historyText", () => {
	it("puts the replay marker above the last rows after a reattach", () => {
		const text = historyText("a\nb\nc\nd", 192_000, 2);
		expect(text).toBe(
			"a\r\nb\r\n\x1b[2m── detached for 3m 12s: output replayed ──\x1b[0m\r\nc\r\nd",
		);
	});

	it("adds no marker when the device was not away", () => {
		expect(historyText("a\nb", null, 24)).toBe("a\r\nb");
	});
});

describe("durationText", () => {
	it("reads the gap in seconds, minutes and hours", () => {
		expect(durationText(0)).toBe("0s");
		expect(durationText(59_999)).toBe("59s");
		expect(durationText(192_000)).toBe("3m 12s");
		expect(durationText(3_900_000)).toBe("1h 5m");
	});
});

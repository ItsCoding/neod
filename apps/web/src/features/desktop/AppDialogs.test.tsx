import { type DesktopApp, defaultDesktopPrefs } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { AppDialogs } from "./AppDialogs";

vi.setConfig({ testTimeout: 20_000 });

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	update: vi.fn(),
	recheck: vi.fn(),
	remove: vi.fn(),
	confirm: vi.fn(),
	sources: vi.fn(),
	totp: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: { confirm: { mutate: mocks.confirm } },
		desktop: {
			apps: {
				update: { mutate: mocks.update },
				recheck: { mutate: mocks.recheck },
				delete: { mutate: mocks.remove },
			},
			sources: { list: { query: mocks.sources } },
		},
	},
}));

const ROUTED: DesktopApp = {
	id: "dddddddddddd",
	title: "NAS",
	url: "http://192.168.1.50:9999",
	icon: { kind: "favicon" },
	route: {
		routeId: "cccccccccccc",
		label: "nas",
		origin: "https://nas.lab.example.test",
		auth: "neo",
		access: { kind: "any" },
		tlsInsecure: false,
		ip: "192.168.1.50",
		port: 9999,
		scheme: "http",
		disabled: null,
	},
	createdAt: 1,
	updatedAt: 1,
};

beforeEach(() => {
	for (const m of Object.values(mocks)) m.mockReset();
	mocks.features.mockResolvedValue(["desktop", "desktop.services", "gateway"]);
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.update.mockResolvedValue(ROUTED);
	mocks.sources.mockResolvedValue({
		publicNames: [],
		direct: [],
		candidates: [],
	});
});

function renderEdit(prefs = defaultDesktopPrefs()) {
	const onPrefs = vi.fn();
	const pin = vi.fn();
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ToastProvider>
				<ConfirmProvider>
					<AppDialogs
						state={{ kind: "edit", app: ROUTED }}
						onClose={() => {}}
						prefs={prefs}
						onPrefs={onPrefs}
						url={{ zone: "lab.example.test", panelOrigins: [], routes: [] }}
						pin={pin}
					/>
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { onPrefs, pin };
}

describe("AppDialogs: where a custom app starts is a preference of its ref", () => {
	it("saving 'Browser tab' stores it under app:<id>", async () => {
		const { onPrefs, pin } = renderEdit();
		await userEvent.selectOptions(
			await screen.findByLabelText("Open in"),
			"tab",
		);
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await vi.waitFor(() => expect(onPrefs).toHaveBeenCalledOnce());
		expect(onPrefs.mock.calls[0]?.[0].overrides["app:dddddddddddd"]).toEqual({
			openIn: "tab",
		});
		expect(pin).not.toHaveBeenCalled();
	});

	it("the stored choice is shown, and saving 'Desktop window' removes it", async () => {
		const prefs = {
			...defaultDesktopPrefs(),
			overrides: { "app:dddddddddddd": { openIn: "tab" } },
		} as ReturnType<typeof defaultDesktopPrefs>;
		const { onPrefs } = renderEdit(prefs);
		const select = (await screen.findByLabelText(
			"Open in",
		)) as HTMLSelectElement;
		expect(select.value).toBe("tab");
		await userEvent.selectOptions(select, "window");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await vi.waitFor(() => expect(onPrefs).toHaveBeenCalledOnce());
		expect(onPrefs.mock.calls[0]?.[0].overrides).toEqual({});
	});

	it("an unchanged default writes no preference", async () => {
		const { onPrefs } = renderEdit();
		await userEvent.click(await screen.findByRole("button", { name: "Save" }));
		await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledOnce());
		expect(onPrefs).not.toHaveBeenCalled();
	});
});

describe("AppDialogs: Re-check address", () => {
	it("a cancelled password shows no error", async () => {
		mocks.recheck.mockRejectedValue(confirmRequiredError());
		const onClose = vi.fn();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<AppDialogs
							state={{ kind: "recheck", entry: { custom: ROUTED } as never }}
							onClose={onClose}
							prefs={defaultDesktopPrefs()}
							onPrefs={vi.fn()}
							url={{
								zone: "lab.example.test",
								panelOrigins: [],
								routes: [],
							}}
							pin={vi.fn()}
						/>
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		const user = userEvent.setup();
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(onClose).toHaveBeenCalled());
		expect(screen.queryByText("The address was not changed")).toBeNull();
	});
});

describe("AppDialogs: deleting an app with sign-in", () => {
	it("asks for the password with the server's sentence, and then deletes", async () => {
		const why =
			"nas asks for sign-in with neod, and the same app added again would start without it";
		mocks.remove
			.mockRejectedValueOnce(
				trpcError(
					`${why}. Send widen: true (your password is asked), or leave it as it is.`,
					"INVALID",
				),
			)
			.mockResolvedValue({ ok: true });
		mocks.confirm.mockResolvedValue({ csrfToken: "t" });
		const user = userEvent.setup();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<AppDialogs
							state={{ kind: "delete", entry: { custom: ROUTED } as never }}
							onClose={() => {}}
							prefs={defaultDesktopPrefs()}
							onPrefs={vi.fn()}
							url={{ zone: "lab.example.test", panelOrigins: [], routes: [] }}
							pin={vi.fn()}
						/>
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		await user.click(
			await screen.findByRole("button", { name: "Delete shortcut" }),
		);
		expect(await screen.findByText(`${why}.`)).toBeTruthy();
		await user.type(
			await screen.findByLabelText("Password"),
			"correct horse battery",
		);
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await waitFor(() =>
			expect(mocks.remove).toHaveBeenLastCalledWith({
				id: ROUTED.id,
				widen: true,
			}),
		);
	});
});

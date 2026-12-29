import { DEFAULT_DROP_SETTINGS } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { keptApp } from "@/test/kept-app";
import { DirectPanel } from "./DirectPanel";
import { SettingsForm } from "./DropSettings";
import { DropZone } from "./DropZone";
import type { DirectEngine, DirectEntry } from "./direct";

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: vi.fn().mockResolvedValue([]) } },
		drop: { settings: { set: { mutate: vi.fn().mockResolvedValue({}) } } },
	},
}));

const entry = (patch: Partial<DirectEntry>): DirectEntry => ({
	id: "a1",
	role: "receive",
	peer: "m1",
	peerLabel: "Anna",
	name: "scan.pdf",
	size: 3,
	state: "offered",
	bytes: 0,
	...patch,
});

function fakeEngine() {
	let entries: DirectEntry[] = [];
	const listeners = new Set<() => void>();
	const set = (next: DirectEntry[]) => {
		entries = next;
		for (const listener of listeners) listener();
	};
	const engine = {
		subscribe: (listener: () => void) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		getSnapshot: () => entries,
		saved: (id: string) =>
			set(entries.map((e) => (e.id === id ? { ...e, saved: true } : e))),
	} as unknown as DirectEngine;
	return { engine, set: (next: DirectEntry[]) => act(() => set(next)) };
}

describe("Drop keeps its phone app mounted", () => {
	it("while a typed text waits to be added, also with the field closed", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		render(<DropZone onDropped={() => {}} onText={async () => {}} />, {
			wrapper: Kept,
		});
		expect(held()).toBe(false);
		await user.click(screen.getByRole("button", { name: "Add text" }));
		await user.type(screen.getByLabelText("Text to add"), "half a note");
		expect(held()).toBe(true);
		await user.click(screen.getByRole("button", { name: "Add text" }));
		expect(held()).toBe(true);
		await user.click(screen.getByRole("button", { name: "Add text" }));
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(held()).toBe(false);
	});

	it("while a direct transfer runs or a received file is not saved", () => {
		const { Kept, held } = keptApp();
		const { engine, set } = fakeEngine();
		render(<DirectPanel engine={engine} members={[]} />, { wrapper: Kept });
		expect(held()).toBe(false);
		for (const state of [
			"offered",
			"waiting",
			"connecting",
			"transferring",
			"fallback",
		] as const) {
			set([entry({ state })]);
			expect(held(), state).toBe(true);
		}
		for (const state of ["failed", "declined", "done"] as const) {
			set([entry({ state, role: state === "done" ? "send" : "receive" })]);
			expect(held(), state).toBe(false);
		}
		set([entry({ state: "done", url: "blob:x" })]);
		expect(held()).toBe(true);
		fireEvent.click(screen.getByRole("link", { name: "Save scan.pdf" }));
		expect(held()).toBe(false);
	});

	it("while the storage settings are changed and not saved", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		render(
			<QueryClientProvider client={new QueryClient()}>
				<ToastProvider>
					<ConfirmProvider>
						<Kept>
							<SettingsForm part="storage" settings={DEFAULT_DROP_SETTINGS} />
						</Kept>
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>,
		);
		expect(held()).toBe(false);
		const quota = screen.getByLabelText(/Quota/) as HTMLInputElement;
		const before = quota.value;
		await user.type(quota, "1");
		expect(held()).toBe(true);
		await user.clear(quota);
		await user.type(quota, before);
		expect(held()).toBe(false);
		// the same number written another way, saved: nothing is left to lose
		await user.type(quota, "0");
		expect(held()).toBe(true);
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() => expect(held()).toBe(false));
	});

	it("keeps typed storage settings when they are changed elsewhere meanwhile", async () => {
		const user = userEvent.setup();
		const client = new QueryClient();
		const ui = (settings: typeof DEFAULT_DROP_SETTINGS) => (
			<QueryClientProvider client={client}>
				<ToastProvider>
					<ConfirmProvider>
						<SettingsForm part="defaults" settings={settings} />
						<SettingsForm part="storage" settings={settings} />
					</ConfirmProvider>
				</ToastProvider>
			</QueryClientProvider>
		);
		const { rerender } = render(ui(DEFAULT_DROP_SETTINGS));
		const quota = screen.getByLabelText(/Quota/) as HTMLInputElement;
		await user.clear(quota);
		await user.type(quota, "77");
		rerender(ui({ ...DEFAULT_DROP_SETTINGS, defaultExpiryDays: 3 }));
		expect(quota.value).toBe("77");
		expect(
			(screen.getByLabelText(/Default expiry/) as HTMLInputElement).value,
		).toBe("3");
		// the other card took its field over, so there is nothing a save would write over
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
		rerender(
			ui({
				...DEFAULT_DROP_SETTINGS,
				defaultExpiryDays: 3,
				quotaBytes: DEFAULT_DROP_SETTINGS.quotaBytes * 2,
			}),
		);
		expect(quota.value).toBe("77");
		expect(screen.getByText("Changed meanwhile")).toBeTruthy();
		await user.click(
			screen.getByRole("button", { name: "Load the new values" }),
		);
		expect(quota.value).not.toBe("77");
		expect(screen.queryByText("Changed meanwhile")).toBeNull();
	});
});

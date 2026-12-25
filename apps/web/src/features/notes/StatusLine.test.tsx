import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { StatusLine } from "./StatusLine";

const local = {
	storage: {
		kind: "local" as const,
		share: null,
		warning: "kept on this machine's disk only",
		freeBytes: null,
	},
	backup: { lastOk: null, lastError: null, pending: 0 },
	filesBytes: 0,
};

afterEach(() => localStorage.clear());

describe("the status line", () => {
	it("says where the files are in the host's words, and the hint can be hidden for good", async () => {
		const { unmount } = render(
			<StatusLine failed={false} live="synced" now={0} status={local} />,
		);
		const line = screen.getByRole("status", { name: "Status" });
		expect(within(line).getByText(/stay on the host's disk/)).toBeTruthy();
		expect(line.textContent).not.toMatch(/machine/);
		await userEvent.click(
			within(line).getByRole("button", { name: "Hide this hint" }),
		);
		expect(within(line).queryByText(/stay on the host's disk/)).toBeNull();
		// the connection state is still there
		expect(within(line).getByText("Synced")).toBeTruthy();
		// and it stays hidden in this browser
		unmount();
		render(<StatusLine failed={false} live="synced" now={0} status={local} />);
		expect(screen.queryByText(/stay on the host's disk/)).toBeNull();
	});

	it("lets the storage hint be hidden on a phone too, and then shows the next line", async () => {
		render(
			<StatusLine
				compact
				failed={false}
				live="synced"
				now={0}
				status={local}
			/>,
		);
		const line = screen.getByRole("status", { name: "Status" });
		expect(within(line).getByText(/stay on the host's disk/)).toBeTruthy();
		await userEvent.click(
			within(line).getByRole("button", { name: "Hide this hint" }),
		);
		expect(within(line).queryByText(/stay on the host's disk/)).toBeNull();
		expect(within(line).getByText("Synced")).toBeTruthy();
	});

	it("says when something typed is not confirmed", () => {
		render(
			<StatusLine
				failed={false}
				live="unconfirmed"
				now={0}
				status={undefined}
			/>,
		);
		expect(screen.getByText("Not confirmed yet")).toBeTruthy();
	});

	it("does not offer to hide a fault", () => {
		render(
			<StatusLine
				failed={false}
				live={null}
				now={0}
				status={{
					...local,
					storage: {
						kind: "down",
						share: "nas1",
						warning: "not mounted",
						freeBytes: null,
					},
				}}
			/>,
		);
		expect(screen.getByText(/NAS storage is down/)).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Hide this hint" })).toBeNull();
	});

	it.each([
		[1_000_000, "(last worked 2 h ago)"],
		[null, "(not since neod started)"],
	])(
		"says beside a failure when the backup last worked (%s)",
		(lastOk, when) => {
			render(
				<StatusLine
					failed={false}
					live={null}
					now={1_000_000 + 2 * 3_600_000}
					status={{
						...local,
						backup: { lastOk, lastError: "NAS busy", pending: 1 },
					}}
				/>,
			);
			expect(screen.getByText(`Backup failing: NAS busy ${when}`)).toBeTruthy();
		},
	);

	it("shows one icon with the line that matters most on a phone, the rest in its tooltip", () => {
		render(
			<StatusLine
				compact
				failed={false}
				live="offline"
				now={0}
				status={{
					...local,
					storage: {
						kind: "nas",
						share: "nas1",
						warning: null,
						freeBytes: null,
					},
					backup: { lastOk: null, lastError: "NAS busy", pending: 0 },
				}}
			/>,
		);
		const line = screen.getByRole("status", { name: "Status" });
		expect(line.querySelectorAll(".nt-status-item")).toHaveLength(1);
		expect(line.textContent).toMatch(/Backup failing: NAS busy/);
		const item = line.querySelector(".nt-status-item");
		expect(item?.getAttribute("title")).toMatch(/NAS \(nas1\)/);
		expect(item?.getAttribute("title")).toMatch(/Offline/);
	});
});

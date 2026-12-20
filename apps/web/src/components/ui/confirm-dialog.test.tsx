import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { ConfirmDialog, Dialog } from "./dialog";

beforeEach(() => {
	mockViewport(true);
});

const deferred = <T,>() => {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
};

function Harness({
	onConfirm,
	confirmText,
}: {
	onConfirm: () => void | Promise<unknown>;
	confirmText?: string;
}) {
	const [open, setOpen] = useState(true);
	return (
		<>
			<button type="button" onClick={() => setOpen(true)}>
				Open
			</button>
			<ConfirmDialog
				open={open}
				onOpenChange={setOpen}
				title="Delete machine?"
				message="web01 and everything in it will be deleted for good."
				confirmLabel="Delete machine"
				danger
				confirmText={confirmText}
				onConfirm={onConfirm}
			/>
		</>
	);
}

const dialog = () => screen.queryByRole("dialog");
const confirmButton = () =>
	screen.getByRole("button", { name: "Delete machine" });

describe("ConfirmDialog (design rule 2)", () => {
	it("a callback that returns nothing closes the dialog at once, as before", async () => {
		const onConfirm = vi.fn();
		render(<Harness onConfirm={onConfirm} />);
		await userEvent.click(confirmButton());
		expect(onConfirm).toHaveBeenCalledTimes(1);
		await waitFor(() => expect(dialog()).toBeNull());
	});

	it("stays open with the confirm button loading until the promise settles, then closes", async () => {
		const call = deferred<void>();
		render(<Harness onConfirm={() => call.promise} />);
		await userEvent.click(confirmButton());
		expect(dialog()).toBeTruthy();
		expect(confirmButton().getAttribute("aria-busy")).toBe("true");
		expect(
			(screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		call.resolve();
		await waitFor(() => expect(dialog()).toBeNull());
	});

	it("shows what a rejected promise says inline, stays open and can be tried again", async () => {
		const onConfirm = vi
			.fn<() => Promise<void>>()
			.mockRejectedValueOnce(new Error("The machine is running."))
			.mockResolvedValueOnce(undefined);
		render(<Harness onConfirm={onConfirm} />);
		await userEvent.click(confirmButton());
		expect(await screen.findByText("The machine is running.")).toBeTruthy();
		expect(dialog()).toBeTruthy();
		expect(confirmButton().getAttribute("aria-busy")).toBeNull();
		await userEvent.click(confirmButton());
		await waitFor(() => expect(dialog()).toBeNull());
		expect(onConfirm).toHaveBeenCalledTimes(2);
	});

	it("a callback that throws before it returns a promise is shown the same way", async () => {
		render(
			<Harness
				onConfirm={() => {
					throw new Error("Not now.");
				}}
			/>,
		);
		await userEvent.click(confirmButton());
		expect(await screen.findByText("Not now.")).toBeTruthy();
		expect(dialog()).toBeTruthy();
	});

	it("a cancelled password confirmation leaves the dialog as it was, without an error", async () => {
		const cancelled = Object.assign(new Error("cancelled"), {
			name: "ConfirmCancelledError",
		});
		render(<Harness onConfirm={() => Promise.reject(cancelled)} />);
		await userEvent.click(confirmButton());
		await waitFor(() =>
			expect(confirmButton().getAttribute("aria-busy")).toBeNull(),
		);
		expect(dialog()).toBeTruthy();
		expect(screen.queryByText("Not done")).toBeNull();
	});

	it("Escape does not close the dialog while the call runs", async () => {
		const call = deferred<void>();
		render(<Harness onConfirm={() => call.promise} />);
		await userEvent.click(confirmButton());
		await userEvent.keyboard("{Escape}");
		expect(dialog()).toBeTruthy();
		call.resolve();
		await waitFor(() => expect(dialog()).toBeNull());
	});

	it("the header close button is disabled while the call runs", async () => {
		const call = deferred<void>();
		render(<Harness onConfirm={() => call.promise} />);
		const close = screen.getByRole("button", { name: "Close" });
		expect((close as HTMLButtonElement).disabled).toBe(false);
		await userEvent.click(confirmButton());
		expect((close as HTMLButtonElement).disabled).toBe(true);
		call.resolve();
		await waitFor(() => expect(dialog()).toBeNull());
	});

	it("the confirm button waits for the typed word", async () => {
		render(<Harness onConfirm={() => {}} confirmText="web01" />);
		const button = confirmButton() as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		await userEvent.type(screen.getByRole("textbox"), "web01");
		expect(button.disabled).toBe(false);
	});
});

describe("initial focus (rule 2): never the X", () => {
	it("lands on the typed-confirm input", async () => {
		render(<Harness onConfirm={() => {}} confirmText="web01" />);
		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByRole("textbox")),
		);
	});

	it("lands on Cancel when there is no field", async () => {
		render(<Harness onConfirm={() => {}} />);
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Cancel" }),
			),
		);
		expect(document.activeElement).not.toBe(
			screen.getByRole("button", { name: "Close" }),
		);
	});

	it("any Dialog focuses its first field, else the first footer button", async () => {
		const { unmount } = render(
			<Dialog
				open
				title="Take snapshot"
				footer={<button type="button">Take</button>}
			>
				<input aria-label="Name" />
			</Dialog>,
		);
		await waitFor(() =>
			expect(document.activeElement).toBe(screen.getByLabelText("Name")),
		);
		unmount();
		render(
			<Dialog
				open
				title="Redeploy"
				footer={<button type="button">Redeploy</button>}
			>
				<p>Sure?</p>
			</Dialog>,
		);
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Redeploy" }),
			),
		);
	});

	it("data-autofocus wins over the first field", async () => {
		render(
			<Dialog open title="Two ways">
				<input aria-label="Name" />
				<button type="button" data-autofocus>
					Use a passkey
				</button>
			</Dialog>,
		);
		await waitFor(() =>
			expect(document.activeElement).toBe(
				screen.getByRole("button", { name: "Use a passkey" }),
			),
		);
	});
});

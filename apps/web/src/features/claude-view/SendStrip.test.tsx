import type { SendView } from "@neo/server";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SendStrip } from "./SendStrip";

afterEach(() => {
	cleanup();
	vi.useRealTimers();
});

const view = (over: Partial<SendView>): SendView => ({
	id: `s_${Math.random().toString(36).slice(2).padEnd(22, "x")}`,
	kind: "prompt",
	source: "mod",
	state: "queued",
	preview: "hello",
	queuedAt: 1,
	...over,
});
const ran = (command: string, output: string) =>
	view({
		kind: "command",
		state: "ran",
		command,
		preview: `/${command}`,
		output,
	});
const noop = () => {};

describe("SendStrip", () => {
	it("renders command output as plain text, never as markup", async () => {
		const { container } = render(
			<SendStrip
				sends={[ran("context", "<b>x</b>\n".repeat(30))]}
				onCancel={noop}
				onRetry={noop}
			/>,
		);
		expect(screen.getAllByText(/<b>x<\/b>/)[0]).toBeTruthy();
		expect(container.querySelector(".cv-send-output b")).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Show all" }));
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
		await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));
		expect(screen.queryByText(/<b>x<\/b>/)).toBeNull();
	});

	it("a command that returned no text says its answer is in the terminal", () => {
		render(
			<SendStrip sends={[ran("context", "")]} onCancel={noop} onRetry={noop} />,
		);
		expect(screen.getByText("/context")).toBeTruthy();
		expect(
			screen.getByText(/shows this command's answer in the terminal/),
		).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Show all" })).toBeNull();
	});

	it("held rows say what Claude waits for and can be cancelled", async () => {
		const onCancel = vi.fn();
		const held = view({ state: "held", heldFor: "draft" });
		render(
			<SendStrip
				sends={[view({ state: "queued" }), held]}
				onCancel={onCancel}
				onRetry={noop}
			/>,
		);
		expect(screen.getByText("Sending…")).toBeTruthy();
		expect(
			screen.getByText("Waiting: you have a draft in the terminal"),
		).toBeTruthy();
		await userEvent.click(
			screen.getAllByRole("button", { name: "Cancel" })[1] as HTMLElement,
		);
		expect(onCancel).toHaveBeenCalledWith(held.id);
	});

	it("a failed row offers Send again, which only hands the text back", async () => {
		const onRetry = vi.fn();
		const onCancel = vi.fn();
		render(
			<SendStrip
				sends={[
					view({ state: "unconfirmed", preview: "do it" }),
					view({
						state: "refused",
						refusedFor: "command",
						kind: "command",
						command: "x",
						preview: "/x",
					}),
					view({ state: "stopped", kind: "stop", preview: "Stop" }),
				]}
				onCancel={onCancel}
				onRetry={onRetry}
			/>,
		);
		expect(screen.getByText(/Not confirmed/)).toBeTruthy();
		expect(
			screen.getByText("Claude Code does not run that command from here."),
		).toBeTruthy();
		expect(screen.getByText("Stopped")).toBeTruthy();
		// Stop is not offered again
		expect(screen.getAllByRole("button", { name: "Send again" })).toHaveLength(
			2,
		);
		await userEvent.click(
			screen.getAllByRole("button", { name: "Send again" })[0] as HTMLElement,
		);
		expect(onRetry).toHaveBeenCalledWith("do it");
		expect(onCancel).not.toHaveBeenCalled();
	});

	it("a row whose preview is cut cannot be sent again, and says so", () => {
		render(
			<SendStrip
				sends={[
					view({
						state: "unconfirmed",
						preview: "a long start",
						cut: true,
					}),
				]}
				onCancel={noop}
				onRetry={noop}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
		expect(screen.getByText(/too long to show in full/i)).toBeTruthy();
	});

	it("a command that runs says that Stop waits behind it", () => {
		render(
			<SendStrip
				sends={[
					view({
						state: "offered",
						kind: "command",
						command: "compact",
						preview: "/compact",
					}),
				]}
				onCancel={noop}
				onRetry={noop}
			/>,
		);
		expect(
			screen.getByText(/Stop is sent only if it ends within 30 seconds/),
		).toBeTruthy();
	});

	it("a panel refusal of the mod is told as such", () => {
		render(
			<SendStrip
				sends={[
					view({
						state: "refused",
						refusedFor: "panel",
						kind: "command",
						command: "usage",
						preview: "/usage",
					}),
				]}
				onCancel={noop}
				onRetry={noop}
			/>,
		);
		expect(screen.getByText(/opens a panel in the terminal/i)).toBeTruthy();
	});

	it("a sent row leaves 10 seconds after the strip first saw it settled", () => {
		vi.useFakeTimers();
		const sent = view({ state: "submitted", preview: "gone soon" });
		render(<SendStrip sends={[sent]} onCancel={noop} onRetry={noop} />);
		expect(screen.getByText("Sent")).toBeTruthy();
		act(() => {
			vi.advanceTimersByTime(9_000);
		});
		expect(screen.getByText("gone soon")).toBeTruthy();
		act(() => {
			vi.advanceTimersByTime(2_000);
		});
		expect(screen.queryByText("gone soon")).toBeNull();
	});

	it("shows nothing when nothing was sent", () => {
		const { container } = render(
			<SendStrip sends={[]} onCancel={noop} onRetry={noop} />,
		);
		expect(container.firstChild).toBeNull();
	});

	it("held rows of a tmux session say why", () => {
		render(
			<SendStrip
				sends={[
					view({
						source: "tmux",
						state: "held",
						heldFor: "terminal",
						preview: "one",
					}),
					view({
						source: "tmux",
						state: "held",
						heldFor: "unreachable",
						preview: "two",
					}),
					view({
						source: "tmux",
						state: "held",
						heldFor: "stopped",
						preview: "three",
					}),
				]}
				onCancel={noop}
				onRetry={noop}
			/>,
		);
		expect(
			screen.getByText(
				"Waiting: the terminal is in use (a menu, vim normal mode or scroll mode)",
			),
		).toBeTruthy();
		expect(
			screen.getByText("Waiting: the machine did not answer"),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Waiting: Claude Code is stopped or in the background. Open the terminal and type `fg`.",
			),
		).toBeTruthy();
	});

	it("the refusals of the tmux route have their own sentences", () => {
		render(
			<SendStrip
				sends={[
					view({ source: "tmux", state: "refused", refusedFor: "not-live" }),
					view({
						source: "tmux",
						state: "refused",
						refusedFor: "not-in-prompt",
					}),
				]}
				onCancel={noop}
				onRetry={noop}
			/>,
		);
		expect(
			screen.getByText(
				"Not sent: Claude Code is not running in this terminal.",
			),
		).toBeTruthy();
		expect(
			screen.getByText("Not sent: the terminal prompt did not show your text."),
		).toBeTruthy();
	});

	it("a pasted refusal says the text sits in the prompt and offers the terminal", async () => {
		const onShowTerminal = vi.fn();
		render(
			<SendStrip
				sends={[
					view({
						source: "tmux",
						state: "refused",
						refusedFor: "dialog-opened",
						pasted: true,
					}),
				]}
				onCancel={noop}
				onRetry={noop}
				onShowTerminal={onShowTerminal}
			/>,
		);
		expect(
			screen.getByText("Not sent: a dialog opened in the terminal."),
		).toBeTruthy();
		expect(
			screen.getByText(
				"Your text is in the terminal prompt. Send or clear it there.",
			),
		).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Open the terminal" }),
		);
		expect(onShowTerminal).toHaveBeenCalled();
		// sending it again would paste it into the same prompt twice
		expect(screen.queryByRole("button", { name: "Send again" })).toBeNull();
	});

	it("a refusal without a pasted text does not mention the prompt", () => {
		render(
			<SendStrip
				sends={[
					view({ source: "tmux", state: "refused", refusedFor: "not-live" }),
				]}
				onCancel={noop}
				onRetry={noop}
				onShowTerminal={noop}
			/>,
		);
		expect(screen.queryByText(/terminal prompt/)).toBeNull();
		expect(screen.getByRole("button", { name: "Send again" })).toBeTruthy();
	});
});

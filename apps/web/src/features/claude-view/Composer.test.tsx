import type { CommandView, LiveStatus } from "@neo/server";
import {
	cleanup,
	fireEvent,
	render,
	screen,
	waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer";
import { parseComposerInput } from "./composer-input";
import { UnlockBar } from "./UnlockBar";
import type { useClaudeSend } from "./useClaudeSend";

afterEach(cleanup);

const status = (over: Partial<LiveStatus> = {}): LiveStatus => ({
	state: "idle",
	newerThanTested: false,
	ambiguous: false,
	sender: { kind: "mod", paused: false },
	...over,
});

const COMMANDS: CommandView[] = [
	{
		name: "usage",
		description: "Show usage",
		source: "builtin",
		allowed: false,
		panel: true,
	},
	{
		name: "compact",
		description: "Compact",
		source: "builtin",
		allowed: true,
	},
	{
		name: "context",
		description: "Show context",
		source: "builtin",
		allowed: true,
	},
	{
		name: "forecast",
		description: "Plugin one",
		source: "plugin",
		allowed: true,
	},
	{
		name: "review",
		description: "Plugin two",
		source: "plugin",
		allowed: false,
	},
];

function fakeSend(
	over: Partial<ReturnType<typeof useClaudeSend>> = {},
): ReturnType<typeof useClaudeSend> {
	return {
		armedUntil: Date.now() + 600_000,
		refreshArmed: vi.fn(),
		arm: vi.fn(async () => {}),
		disarm: vi.fn(async () => {}),
		send: vi.fn(async () => true),
		stop: vi.fn(async () => true),
		cancel: vi.fn(async () => {}),
		commands: COMMANDS,
		blocked: null,
		error: null,
		...over,
	};
}

function Host({
	send,
	st = status(),
	initial = "",
}: {
	send: ReturnType<typeof useClaudeSend>;
	st?: LiveStatus;
	initial?: string;
}) {
	const [value, setValue] = useState(initial);
	return (
		<Composer
			sessionId="abcdefghij"
			send={send}
			status={st}
			value={value}
			onChange={setValue}
		/>
	);
}

describe("Composer, typing through the terminal", () => {
	it("says so under the box, and a session with the mod does not", () => {
		const { unmount } = render(
			<Host send={fakeSend()} st={status({ sender: { kind: "tmux" } })} />,
		);
		expect(screen.getByText("Typing through the terminal")).toBeTruthy();
		// the box is usable: nothing is missing in the session
		expect(
			(
				screen.getByRole("textbox", {
					name: "Message Claude Code",
				}) as HTMLTextAreaElement
			).disabled,
		).toBe(false);
		unmount();
		render(<Host send={fakeSend()} />);
		expect(screen.queryByText("Typing through the terminal")).toBeNull();
	});

	it("shows Stop while Claude works, on a tmux session as well", async () => {
		const send = fakeSend();
		render(
			<Host
				send={send}
				st={status({ state: "busy", sender: { kind: "tmux" } })}
			/>,
		);
		await userEvent.click(screen.getByRole("button", { name: "Stop" }));
		expect(send.stop).toHaveBeenCalled();
	});
});

describe("Composer", () => {
	it("is locked until unlocked, and says why", async () => {
		const send = fakeSend({ armedUntil: null, blocked: "Unlock to send." });
		render(<Host send={send} />);
		const box = screen.getByRole("textbox", { name: "Message Claude Code" });
		expect((box as HTMLTextAreaElement).disabled).toBe(true);
		expect(box.getAttribute("placeholder")).toBe("Unlock to send.");
		for (const chip of screen.getAllByRole("button", {
			name: /^\/(compact)$/,
		}))
			expect((chip as HTMLButtonElement).disabled).toBe(true);
		// the unlock bar is what offers the unlock
		const onArm = vi.fn();
		render(<UnlockBar armedUntil={null} onArm={onArm} onLock={() => {}} />);
		await userEvent.click(
			screen.getByRole("button", { name: "Unlock for 10 minutes" }),
		);
		expect(onArm).toHaveBeenCalled();
		expect(screen.getByText("Sending is locked.")).toBeTruthy();
	});

	it("sends a prompt and a command, chips run their command", async () => {
		const user = userEvent.setup();
		const send = fakeSend();
		render(<Host send={send} />);
		await user.type(
			screen.getByRole("textbox", { name: "Message Claude Code" }),
			"hi",
		);
		await user.click(screen.getByRole("button", { name: "Send" }));
		expect(send.send).toHaveBeenCalledWith("hi");
		// a taken message clears the box
		expect(
			(
				screen.getByRole("textbox", {
					name: "Message Claude Code",
				}) as HTMLTextAreaElement
			).value,
		).toBe("");
		await user.click(screen.getByRole("button", { name: "/compact" }));
		expect(send.send).toHaveBeenLastCalledWith("/compact");
		// the commands that open a panel in the terminal are no chips, and /context shows nothing on the phone
		for (const name of ["usage", "cost", "model", "context"])
			expect(screen.queryByRole("button", { name: `/${name}` })).toBeNull();
		// the owner's command the mod reports and neo allows is a chip too; one neo does not allow is not
		await user.click(screen.getByRole("button", { name: "/forecast" }));
		expect(send.send).toHaveBeenLastCalledWith("/forecast");
		expect(screen.queryByRole("button", { name: "/review" })).toBeNull();
	});

	it("Enter sends and Shift+Enter is a new line; a refused send keeps the draft", async () => {
		const user = userEvent.setup();
		const send = fakeSend({ send: vi.fn(async () => false) });
		render(<Host send={send} />);
		const box = screen.getByRole("textbox", { name: "Message Claude Code" });
		await user.type(box, "one{Shift>}{Enter}{/Shift}two");
		expect((box as HTMLTextAreaElement).value).toBe("one\ntwo");
		await user.type(box, "{Enter}");
		expect(send.send).toHaveBeenCalledWith("one\ntwo");
		expect((box as HTMLTextAreaElement).value).toBe("one\ntwo");
	});

	it("a slash opens the command sheet and a not-allowed command cannot be picked", async () => {
		const user = userEvent.setup();
		render(<Host send={fakeSend()} />);
		const box = screen.getByRole("textbox", { name: "Message Claude Code" });
		await user.type(box, "/");
		const list = screen.getByRole("listbox", { name: "Commands" });
		expect(list).toBeTruthy();
		await user.type(box, "re");
		const review = screen.getByRole("option", { name: /\/review/ });
		expect(review.getAttribute("aria-disabled")).toBe("true");
		expect(review.textContent).toContain("Allow in Settings");
		await user.click(review);
		expect((box as HTMLTextAreaElement).value).toBe("/re");
		// an allowed one fills the box
		await user.clear(box);
		await user.type(box, "/fo");
		await user.click(screen.getByRole("option", { name: /\/forecast/ }));
		expect((box as HTMLTextAreaElement).value).toBe("/forecast ");
		// a space ends the sheet
		expect(screen.queryByRole("listbox")).toBeNull();
	});

	it("a command that opens a panel in the terminal is listed with a note and cannot be picked", async () => {
		const user = userEvent.setup();
		render(<Host send={fakeSend()} />);
		const box = screen.getByRole("textbox", { name: "Message Claude Code" });
		await user.type(box, "/us");
		const usage = screen.getByRole("option", { name: /\/usage/ });
		expect(usage.getAttribute("aria-disabled")).toBe("true");
		expect(usage.textContent).toContain("Opens a panel in the terminal");
		expect(usage.textContent).not.toContain("Allow in Settings");
		await user.click(usage);
		expect((box as HTMLTextAreaElement).value).toBe("/us");
	});

	it("shows Stop only while Claude works", async () => {
		const user = userEvent.setup();
		const send = fakeSend();
		const { rerender } = render(
			<Host send={send} st={status({ state: "idle" })} />,
		);
		expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
		rerender(<Host send={send} st={status({ state: "busy" })} />);
		expect(screen.getByText(/this will wait until it is free/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Stop" }));
		expect(send.stop).toHaveBeenCalled();
	});

	it("asks before /clear", async () => {
		const user = userEvent.setup();
		const send = fakeSend();
		render(<Host send={send} initial="/clear" />);
		await user.click(screen.getByRole("button", { name: "Send" }));
		expect(send.send).not.toHaveBeenCalled();
		expect(screen.getByText("Clear the conversation?")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Clear" }));
		expect(send.send).toHaveBeenCalledWith("/clear");
	});

	it("/clear sends the text that asked, not what the box says by then", async () => {
		const user = userEvent.setup();
		const send = fakeSend();
		const { rerender } = render(
			<Composer
				sessionId="abcdefghij"
				send={send}
				status={status()}
				value="/clear"
				onChange={() => {}}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Send" }));
		// the dialog is open; the draft changes behind it (a retry fills the box)
		rerender(
			<Composer
				sessionId="abcdefghij"
				send={send}
				status={status()}
				value="something else"
				onChange={() => {}}
			/>,
		);
		await user.click(screen.getByRole("button", { name: "Clear" }));
		expect(send.send).toHaveBeenCalledTimes(1);
		expect(send.send).toHaveBeenCalledWith("/clear");
	});

	it("shows the last refusal", () => {
		render(<Host send={fakeSend({ error: "Too many messages." })} />);
		expect(screen.getByRole("alert").textContent).toBe("Too many messages.");
	});
});

describe("UnlockBar", () => {
	it("says how long the unlock lasts and locks again", async () => {
		const onLock = vi.fn();
		render(
			<UnlockBar
				armedUntil={Date.now() + 7 * 60_000 - 1_000}
				onArm={() => {}}
				onLock={onLock}
			/>,
		);
		expect(screen.getByText("Unlocked, 7 min left")).toBeTruthy();
		await userEvent.click(screen.getByRole("button", { name: "Lock" }));
		expect(onLock).toHaveBeenCalled();
	});
});

describe("UnlockBar when locked with messages waiting", () => {
	it("offers to cancel what waits, without an unlock", async () => {
		const onCancelWaiting = vi.fn();
		render(
			<UnlockBar
				armedUntil={null}
				waiting={2}
				onArm={() => {}}
				onLock={() => {}}
				onCancelWaiting={onCancelWaiting}
			/>,
		);
		expect(screen.getByText("Sending is locked.")).toBeTruthy();
		await userEvent.click(
			screen.getByRole("button", { name: "Cancel what waits (2)" }),
		);
		expect(onCancelWaiting).toHaveBeenCalled();
	});
	it("shows nothing to cancel when nothing waits", () => {
		render(
			<UnlockBar
				armedUntil={null}
				waiting={0}
				onArm={() => {}}
				onLock={() => {}}
				onCancelWaiting={() => {}}
			/>,
		);
		expect(
			screen.queryByRole("button", { name: /Cancel what waits/ }),
		).toBeNull();
	});
});

describe("Composer hints", () => {
	it("a session without the mod says how to load it, with a link to Settings", () => {
		render(
			<Host
				send={fakeSend({
					blocked: "The neod mod is not loaded in this Claude session.",
				})}
				st={status({ sender: { kind: "none" } })}
			/>,
		);
		expect(screen.getByText(/\/reload-plugins in the terminal/)).toBeTruthy();
		expect(
			screen
				.getByRole("link", { name: /Security & keys/ })
				.getAttribute("href"),
		).toBe("/settings/security");
	});

	it("an outdated mod says to press Update and then Load", () => {
		render(
			<Host
				send={fakeSend()}
				st={status({ sender: { kind: "mod", paused: false, outdated: true } })}
			/>,
		);
		expect(
			screen.getByText(/press Update and then Load in Settings/),
		).toBeTruthy();
	});

	it("no hint while Claude is not running", () => {
		render(
			<Host
				send={fakeSend({
					blocked: "Claude Code is not running in this session.",
				})}
				st={status({ state: "none", sender: { kind: "none" } })}
			/>,
		);
		expect(screen.queryByText(/reload-plugins/)).toBeNull();
	});
});

describe("Composer, attached files", () => {
	const ID = "abcdefghij";
	const json = (body: unknown) =>
		new Response(JSON.stringify(body), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	afterEach(() => vi.unstubAllGlobals());

	it("puts the path of a picked file into the text at the cursor, for either sender", async () => {
		const user = userEvent.setup();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				json({ ok: true, path: "/home/a/p/x y.png", name: "x y.png", size: 3 }),
			),
		);
		render(
			<Host
				send={fakeSend()}
				st={status({ sender: { kind: "tmux" } })}
				initial="look at"
			/>,
		);
		const box = screen.getByRole("textbox", {
			name: "Message Claude Code",
		}) as HTMLTextAreaElement;
		await user.upload(
			screen.getByTestId("attach-input"),
			new File([new Uint8Array(3)], "x y.png"),
		);
		await waitFor(() => expect(box.value).toBe("look at '/home/a/p/x y.png' "));
	});

	it("a file pasted into the box is attached, not typed", async () => {
		const fetchMock = vi.fn(async () =>
			json({ ok: true, path: "/p/shot.png", name: "shot.png", size: 3 }),
		);
		vi.stubGlobal("fetch", fetchMock);
		render(<Host send={fakeSend()} />);
		const box = screen.getByRole("textbox", {
			name: "Message Claude Code",
		}) as HTMLTextAreaElement;
		const file = new File([new Uint8Array(3)], "shot.png");
		fireEvent.paste(box, {
			clipboardData: { files: [file], items: [], types: ["Files"] },
		});
		await waitFor(() => expect(box.value).toBe("Attached: /p/shot.png "));
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("a file attached to an empty box does not make the message a command", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () =>
				json({ ok: true, path: "/p/shot.png", name: "shot.png", size: 3 }),
			),
		);
		const user = userEvent.setup();
		render(<Host send={fakeSend()} />);
		const box = screen.getByRole("textbox", {
			name: "Message Claude Code",
		}) as HTMLTextAreaElement;
		await user.upload(
			screen.getByTestId("attach-input"),
			new File([new Uint8Array(3)], "shot.png"),
		);
		await waitFor(() => expect(box.value).toBe("Attached: /p/shot.png "));
		await user.type(box, "what is this?");
		expect(parseComposerInput(box.value)).toEqual({
			kind: "prompt",
			text: "Attached: /p/shot.png what is this?",
		});
		// a path that lands after other text needs no word before it
		expect(box.value.startsWith("/")).toBe(false);
	});

	it("is off while sending is off", () => {
		render(<Host send={fakeSend({ blocked: "Unlock to send." })} />);
		expect(
			(screen.getByRole("button", { name: "Attach file" }) as HTMLButtonElement)
				.disabled,
		).toBe(true);
		expect(ID).toBe("abcdefghij");
	});
});

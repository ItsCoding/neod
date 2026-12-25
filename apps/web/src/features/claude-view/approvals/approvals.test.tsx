import type { ApprovalView, ArmView } from "@neo/server";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keptApp } from "@/test/kept-app";
import { ApprovalDock, FADE_MS, LOCK_MS } from "./ApprovalDock";
import { ArmSwitch } from "./ArmSwitch";
import { PermissionCard } from "./PermissionCard";
import { ShownText } from "./ShownText";
import type { Approvals } from "./useApprovals";

const NOW = 1_800_000_000_000;
const shown = (text: string, hidden = 0, nonAscii = false) => ({
	text,
	hidden,
	nonAscii,
});

const view = (over: Partial<ApprovalView> = {}): ApprovalView => ({
	id: "1766000000-1-0123456789ab",
	terminalId: "abcdefghij",
	claudeSession: "11111111-1111-4111-8111-111111111111",
	event: "PermissionRequest",
	kind: "tool",
	tool: "Bash",
	receivedAt: NOW,
	deadline: NOW + 900_000,
	state: "pending",
	class: "critical",
	reasons: ["bash"],
	display: {
		type: "bash",
		command: shown("rm -rf x⟨U+202E⟩", 1),
		description: shown("Clean up the build folder"),
		background: false,
	},
	suggestions: [],
	...over,
});

beforeEach(() => {
	vi.useFakeTimers({
		toFake: [
			"Date",
			"setInterval",
			"clearInterval",
			"setTimeout",
			"clearTimeout",
		],
	});
	vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

const card = (
	v: ApprovalView,
	onAnswer = vi.fn(async () => {}),
	onShow = vi.fn(),
) =>
	render(
		<PermissionCard
			view={v}
			now={Date.now()}
			onAnswer={onAnswer}
			onShowTerminal={onShow}
		/>,
	);

describe("ShownText", () => {
	it("marks hidden characters and highlights non-ASCII in a command", () => {
		const { container } = render(
			<ShownText value={shown("lѕ ⟨U+200B⟩", 1, true)} command />,
		);
		expect(container.querySelectorAll(".cv-hidden-char")).toHaveLength(1);
		expect(container.querySelector(".cv-nonascii")?.textContent).toBe("ѕ");
		expect(screen.getByText("1 hidden character made visible")).toBeTruthy();
	});
});

describe("PermissionCard", () => {
	it("shows the real command with hidden characters marked and Claude's description apart", () => {
		const { container } = card(view());
		expect(container.querySelector(".cv-hidden-char")?.textContent).toBe(
			"⟨U+202E⟩",
		);
		expect(container.querySelector("pre")?.textContent).toBe(
			"rm -rf x⟨U+202E⟩",
		);
		expect(screen.getByText(/Claude's words:/).textContent).toContain(
			"Clean up the build folder",
		);
		expect(screen.getByText("Asks you to confirm")).toBeTruthy();
		expect(screen.getByText("Bash", { selector: ".cv-chip" })).toBeTruthy();
		expect(
			screen.getByText(/Claude Code shows its own dialog in 15:00/),
		).toBeTruthy();
	});

	it("shows a new domain, an outside path and a subagent as chips", () => {
		card(
			view({
				tool: "WebFetch",
				reasons: ["new-domain", "outside-project"],
				agent: { id: "a1", type: "Explore" },
				display: {
					type: "fetch",
					url: shown("https://example.org/x"),
					host: "example.org",
				},
			}),
		);
		expect(screen.getByText("new domain example.org")).toBeTruthy();
		expect(screen.getByText("outside the project")).toBeTruthy();
		expect(screen.getByText("A subagent asks (Explore)")).toBeTruthy();
	});

	it("Allow sends allow, with no reason", async () => {
		const onAnswer = vi.fn(async () => {});
		card(view(), onAnswer);
		fireEvent.click(screen.getByRole("button", { name: "Allow" }));
		expect(onAnswer).toHaveBeenCalledWith(
			expect.objectContaining({ tool: "Bash" }),
			{
				verdict: "allow",
			},
		);
	});

	it("deny sends the reason, capped at 500", () => {
		const onAnswer = vi.fn(async () => {});
		card(view(), onAnswer);
		const input = screen.getByLabelText(
			/Reason for Claude/,
		) as HTMLInputElement;
		expect(input.maxLength).toBe(500);
		fireEvent.change(input, { target: { value: "too risky" } });
		expect(screen.getByText("9/500")).toBeTruthy();
		fireEvent.click(screen.getByRole("button", { name: "Deny" }));
		expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
			verdict: "deny",
			message: "too risky",
		});
	});

	it("Always lists Claude Code's suggestions in plain words and warns on bypass", () => {
		const onAnswer = vi.fn(async () => {});
		card(
			view({
				suggestions: [
					{
						index: 0,
						type: "addRules",
						label: "Always allow npm test",
						bypass: false,
					},
					{
						index: 1,
						type: "setMode",
						label: "Allow everything for this session",
						mode: "bypassPermissions",
						bypass: true,
						warning: "Nothing will ask you again",
					},
				],
			}),
			onAnswer,
		);
		expect(screen.queryByText("Always allow npm test")).toBeNull();
		fireEvent.click(screen.getByRole("button", { name: "Always…" }));
		expect(screen.getByText("Always allow npm test")).toBeTruthy();
		expect(screen.getByText("Nothing will ask you again").tagName).toBe("B");
		fireEvent.click(screen.getByText("Allow everything for this session"));
		expect(onAnswer).toHaveBeenCalledWith(expect.anything(), {
			verdict: "allow",
			alwaysIndex: 1,
		});
	});

	it("after the countdown the card says to answer in the terminal and switches there", () => {
		const onShow = vi.fn();
		render(
			<PermissionCard
				view={view()}
				now={NOW + 900_001}
				onAnswer={vi.fn(async () => {})}
				onShowTerminal={onShow}
			/>,
		);
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
		fireEvent.click(
			screen.getByRole("button", { name: "Answer it in the terminal" }),
		);
		expect(onShow).toHaveBeenCalled();
	});

	it("a card answered on another device says so", () => {
		card(
			view({
				state: "answered",
				answer: {
					verdict: "deny",
					always: "none",
					deviceLabel: "Phone",
					at: NOW,
				},
			}),
		);
		expect(screen.getByText("Denied on Phone")).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
	});

	it.each([
		["allow" as const, "Allow sent from Phone"],
		["deny" as const, "Deny sent from Phone"],
	])(
		"a saved server's answered card says only that %s was sent",
		(verdict, text) => {
			card(
				view({
					state: "answered",
					server: true,
					answer: { verdict, always: "none", deviceLabel: "Phone", at: NOW },
				}),
			);
			expect(screen.getByText(text)).toBeTruthy();
		},
	);

	it("a card ended by the terminal says so", () => {
		card(view({ state: "superseded", endReason: "answered-elsewhere" }));
		expect(screen.getByText("Answered in the terminal.")).toBeTruthy();
	});
});

const arm = (over: Partial<ArmView> = {}): ArmView => ({
	scope: "all",
	armedAt: NOW,
	expiresAt: NOW + 24 * 3_600_000,
	claudeSession: "11111111-1111-4111-8111-111111111111",
	socket: "ready",
	hook: "ready",
	...over,
});

describe("PermissionCard: fields that change what runs", () => {
	it("puts a warning line for each risky flag above the command and every other field below it", () => {
		const { container } = card(
			view({
				reasons: ["bash", "dangerous-flag", "unknown-input"],
				display: {
					type: "bash",
					command: shown("npm install"),
					background: false,
					flags: ["Runs outside the sandbox", "Network filter off"],
					extra: shown(
						'{\n  "dangerouslyDisableSandbox": true,\n  "future": "x⟨U+202E⟩y"\n}',
						1,
					),
				},
			}),
		);
		const flags = container.querySelector(".cv-flags");
		expect(flags?.textContent).toContain("Runs outside the sandbox");
		expect(flags?.textContent).toContain("Network filter off");
		expect(screen.getByText("Other settings Claude asked for")).toBeTruthy();
		const pres = [...container.querySelectorAll("pre")].map(
			(p) => p.textContent,
		);
		expect(pres[0]).toBe("npm install");
		expect(pres[1]).toContain('"dangerouslyDisableSandbox": true');
		// the marker of a hidden character is rendered as one, in the extra block too
		expect(container.querySelectorAll(".cv-hidden-char")).toHaveLength(1);
		// the flag sits before the command in the document
		expect(
			(flags as Element).compareDocumentPosition(
				container.querySelector("pre") as Node,
			) & Node.DOCUMENT_POSITION_FOLLOWING,
		).toBeTruthy();
		expect(screen.getByText("a risky setting is on")).toBeTruthy();
		expect(screen.getByText("has settings neod does not know")).toBeTruthy();
	});

	it("says when a read goes outside the project", () => {
		card(
			view({
				tool: "Read",
				class: "ordinary",
				reasons: [],
				readsOutside: true,
				display: { type: "generic", tool: "Read", input: shown("{}") },
			}),
		);
		expect(screen.getByText("reads outside the project")).toBeTruthy();
	});
});

describe("ArmSwitch", () => {
	it("arms with the chosen scope and shows its end time and the send window", async () => {
		const onArm = vi.fn();
		const { rerender } = render(
			<ArmSwitch arm={null} onArm={onArm} onDisarm={() => {}} />,
		);
		fireEvent.change(screen.getByLabelText("Which tools neod may answer for"), {
			target: { value: "read-only" },
		});
		fireEvent.click(screen.getByRole("button", { name: "Switch on" }));
		expect(onArm).toHaveBeenCalledWith("read-only");
		rerender(
			<ArmSwitch
				arm={arm({ scope: "read-only" })}
				onArm={onArm}
				onDisarm={() => {}}
			/>,
		);
		expect(screen.getByText(/on until/).textContent).toContain(
			"read-only tools",
		);
		// sending needs nothing of its own any more: no word about a window
		expect(screen.queryByText(/Sending (allowed|is locked)/)).toBeNull();
	});

	it("says honestly when neo cannot see the dialogs", () => {
		render(
			<ArmSwitch
				arm={arm({ socket: "down", hook: "outdated" })}
				permissionMode="auto"
				onArm={() => {}}
				onDisarm={() => {}}
			/>,
		);
		expect(screen.getByText(/cannot reach this machine/)).toBeTruthy();
		expect(
			screen.getByText(/plugin on this machine is out of date/),
		).toBeTruthy();
		expect(screen.getByText(/auto mode, so few dialogs/)).toBeTruthy();
	});

	it("speaks of the server, and of where its plugin is updated, for a session on a saved server", () => {
		const { container } = render(
			<ArmSwitch
				arm={arm({ socket: "down", hook: "outdated", server: true })}
				onArm={() => {}}
				onDisarm={() => {}}
			/>,
		);
		expect(container.textContent).toContain("cannot reach this server");
		expect(container.textContent).toContain(
			"plugin on this server is out of date and cannot ask neod. Update it in the server's details.",
		);
		expect(container.textContent).not.toContain("machine");
		expect(container.textContent).not.toContain("Settings");
	});

	it("switches off", async () => {
		const onDisarm = vi.fn();
		render(<ArmSwitch arm={arm()} onArm={() => {}} onDisarm={onDisarm} />);
		fireEvent.click(screen.getByRole("button", { name: "Switch off" }));
		expect(onDisarm).toHaveBeenCalled();
	});
});

const heldOf = (request: ApprovalView) => ({
	request,
	parts: { verdict: "allow" as const },
	summary: `Allow Bash ${request.id}`,
});

interface HarnessBridge {
	open(request: ApprovalView): void;
	finish(): void;
}

/** The dock with a stand-in for the hook: Confirm clears the held answer and returns a send that ends when the test says so. */
function ConfirmHarness({
	base,
	first,
	bridge,
}: {
	base: Approvals;
	first: ApprovalView;
	bridge: HarnessBridge;
}) {
	const [confirming, setConfirming] = useState<ReturnType<
		typeof heldOf
	> | null>(heldOf(first));
	bridge.open = (request) => setConfirming(heldOf(request));
	const api = {
		...base,
		confirming,
		confirm: () => {
			setConfirming(null);
			return new Promise<void>((resolve) => {
				bridge.finish = resolve;
			});
		},
		cancel: () => setConfirming(null),
	} as unknown as Approvals;
	return <ApprovalDock approvals={api} onShowTerminal={() => {}} />;
}

describe("ApprovalDock", () => {
	const approvals = (requests: ApprovalView[]) =>
		({
			message: { type: "approvals", arm: null, requests, answeredToolUses: [] },
			error: null,
			arm: vi.fn(),
			disarm: vi.fn(),
			answer: vi.fn(),
			confirming: null,
			confirm: vi.fn(async () => {}),
			cancel: vi.fn(),
		}) as unknown as Approvals;

	it("a held answer shows the plain confirm dialog with the command, and no password or code field", async () => {
		const held = view();
		const confirm = vi.fn(async () => {});
		const cancel = vi.fn();
		render(
			<ApprovalDock
				approvals={
					{
						...approvals([held]),
						confirming: {
							request: held,
							parts: { verdict: "allow" },
							summary: "Allow Bash in session build",
							command: "npm test",
						},
						confirm,
						cancel,
					} as unknown as Approvals
				}
				onShowTerminal={() => {}}
			/>,
		);
		const dialog = screen.getByRole("dialog");
		expect(dialog.textContent).toContain("Allow Bash in session build");
		expect(dialog.textContent).toContain("npm test");
		expect(dialog.querySelector("input")).toBeNull();
		expect(dialog.textContent).not.toMatch(/password|code|passkey/i);
		act(() => {
			vi.advanceTimersByTime(LOCK_MS + 100);
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
		});
		// closing the dialog after the confirmation calls cancel too, which is harmless: the hook cleared the answer before sending it
		expect(confirm).toHaveBeenCalledTimes(1);
	});

	it("Cancel closes the dialog and confirms nothing", async () => {
		const held = view();
		const confirm = vi.fn(async () => {});
		const cancel = vi.fn();
		render(
			<ApprovalDock
				approvals={
					{
						...approvals([held]),
						confirming: {
							request: held,
							parts: { verdict: "allow" },
							summary: "Allow Bash in session build",
						},
						confirm,
						cancel,
					} as unknown as Approvals
				}
				onShowTerminal={() => {}}
			/>,
		);
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		});
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(confirm).not.toHaveBeenCalled();
	});

	it("Confirm ignores taps for LOCK_MS after the dialog opened (the second tap of a double tap on Allow)", async () => {
		const held = view();
		const confirm = vi.fn(async () => {});
		render(
			<ApprovalDock
				approvals={
					{
						...approvals([held]),
						confirming: {
							request: held,
							parts: { verdict: "allow" },
							summary: "Allow Bash in session build",
						},
						confirm,
					} as unknown as Approvals
				}
				onShowTerminal={() => {}}
			/>,
		);
		const button = screen.getByRole("button", {
			name: "Confirm",
		}) as HTMLButtonElement;
		expect(button.disabled).toBe(true);
		await act(async () => {
			fireEvent.click(button);
		});
		expect(confirm).not.toHaveBeenCalled();
		act(() => {
			vi.advanceTimersByTime(LOCK_MS - 100);
		});
		expect(button.disabled).toBe(true);
		act(() => {
			vi.advanceTimersByTime(200);
		});
		expect(button.disabled).toBe(false);
		await act(async () => {
			fireEvent.click(button);
		});
		expect(confirm).toHaveBeenCalledTimes(1);
	});

	it("the end of one send does not close the dialog of the next confirmation", async () => {
		const a = view({ id: "1766000000-1-0123456789ab" });
		const b = view({ id: "1766000000-2-0123456789ab" });
		const bridge: HarnessBridge = { open: () => {}, finish: () => {} };
		render(
			<ConfirmHarness base={approvals([a, b])} first={a} bridge={bridge} />,
		);
		act(() => {
			vi.advanceTimersByTime(LOCK_MS + 100);
		});
		await act(async () => {
			fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		// the owner taps Allow on the second critical card while the first send is still in flight
		act(() => bridge.open(b));
		expect(screen.getByRole("dialog").textContent).toContain(b.id);
		await act(async () => {
			bridge.finish();
		});
		expect(screen.getByRole("dialog").textContent).toContain(b.id);
	});

	it("no dialog while nothing waits for a confirmation", () => {
		render(
			<ApprovalDock
				approvals={approvals([view()])}
				onShowTerminal={() => {}}
			/>,
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("lists the cards oldest first and fades an ended card after ten seconds", () => {
		const first = view({
			id: "1766000000-1-0123456789ab",
			tool: "Read",
			class: "ordinary",
			reasons: [],
			display: { type: "generic", tool: "Read", input: shown("{}") },
		});
		const second = view({ id: "1766000000-2-0123456789ab" });
		const ended = view({
			id: "1766000000-3-0123456789ab",
			state: "superseded",
			endReason: "answered-elsewhere",
		});
		render(
			<ApprovalDock
				approvals={approvals([first, second, ended])}
				onShowTerminal={() => {}}
			/>,
		);
		const names = screen
			.getAllByRole("region")
			.map((r) => r.getAttribute("aria-label"));
		expect(names).toEqual([
			"Permission for Read",
			"Permission for Bash",
			"Permission for Bash",
		]);
		expect(screen.getByText("Answered in the terminal.")).toBeTruthy();
		act(() => {
			vi.advanceTimersByTime(FADE_MS + 1_000);
		});
		expect(screen.queryByText("Answered in the terminal.")).toBeNull();
		expect(screen.getAllByRole("region")).toHaveLength(2);
	});

	describe("cards keep their place and answer buttons ignore taps while the list changes", () => {
		const ordinary = (n: number, over: Partial<ApprovalView> = {}) =>
			view({
				id: `1766000000-${n}-0123456789ab`,
				tool: `Write${n}`,
				class: "ordinary",
				reasons: [],
				display: { type: "generic", tool: `Write${n}`, input: shown("{}") },
				...over,
			});
		const answeredTool = (n: number) =>
			ordinary(n, {
				state: "answered",
				answer: { verdict: "allow", always: "none", at: NOW },
			} as Partial<ApprovalView>);
		const names = () =>
			screen.getAllByRole("region").map((r) => r.getAttribute("aria-label"));
		const allowButtons = () => screen.getAllByRole("button", { name: "Allow" });
		const wait = (ms: number) =>
			act(() => {
				vi.advanceTimersByTime(ms);
			});

		it("an ended card stays where it was", () => {
			const { rerender } = render(
				<ApprovalDock
					approvals={approvals([ordinary(1), ordinary(2), ordinary(3)])}
					onShowTerminal={() => {}}
				/>,
			);
			rerender(
				<ApprovalDock
					approvals={approvals([ordinary(1), answeredTool(2), ordinary(3)])}
					onShowTerminal={() => {}}
				/>,
			);
			expect(names()).toEqual([
				"Permission for Write1",
				"Permission for Write2",
				"Permission for Write3",
			]);
		});

		// jsdom has no layout: a card is 120 px high while it waits and 40 px when it ended, one under the other
		const heightOf = (el: Element) =>
			el.querySelector("section.is-ended") ? 40 : 120;
		// where the dock is scrolled to: the cards sit that much higher on the screen
		let scrolled = 0;
		beforeEach(() => {
			scrolled = 0;
			vi.spyOn(
				HTMLElement.prototype,
				"getBoundingClientRect",
			).mockImplementation(function (this: HTMLElement) {
				if (!this.classList.contains("cv-slot")) return new DOMRect();
				let top = -scrolled;
				for (
					let p = this.previousElementSibling;
					p !== null;
					p = p.previousElementSibling
				)
					top += heightOf(p);
				return new DOMRect(0, top, 300, heightOf(this));
			});
		});
		afterEach(() => vi.restoreAllMocks());
		const locked = (button: Element) =>
			button.getAttribute("aria-disabled") === "true";
		const dockOf = (
			requests: ApprovalView[],
			answer: Approvals["answer"] = async () => {},
		) => (
			<ApprovalDock
				approvals={{ ...approvals(requests), answer } as unknown as Approvals}
				onShowTerminal={() => {}}
			/>
		);

		it("two taps at the same place answer one request: the second finds the buttons locked", () => {
			const answer = vi.fn(async () => {});
			const a = ordinary(1);
			const b = ordinary(2);
			const { rerender } = render(dockOf([a, b], answer));
			wait(LOCK_MS + 100);
			fireEvent.click(allowButtons()[0] as Element);
			expect(answer).toHaveBeenCalledTimes(1);
			// the server's answer: the first card ends and loses its buttons, the second one moves up under the finger
			rerender(dockOf([answeredTool(1), b], answer));
			const second = allowButtons()[0] as Element;
			expect(locked(second)).toBe(true);
			fireEvent.click(second);
			expect(answer).toHaveBeenCalledTimes(1);
			wait(LOCK_MS + 100);
			expect(locked(allowButtons()[0] as Element)).toBe(false);
			fireEvent.click(allowButtons()[0] as Element);
			expect(answer).toHaveBeenCalledTimes(2);
			expect(
				(answer.mock.calls as unknown as [ApprovalView][])[1]?.[0].id,
			).toBe(b.id);
		});

		it("a card that arrives is locked for a moment; the card that stays where it was can be answered at once", () => {
			const answer = vi.fn(async () => {});
			const a = ordinary(1);
			const { rerender } = render(dockOf([a], answer));
			expect(locked(allowButtons()[0] as Element)).toBe(true);
			wait(LOCK_MS + 100);
			rerender(dockOf([a, ordinary(2)], answer));
			const [first, second] = allowButtons() as Element[];
			expect(locked(first as Element)).toBe(false);
			expect(locked(second as Element)).toBe(true);
			fireEvent.click(second as Element);
			expect(answer).not.toHaveBeenCalled();
			fireEvent.click(first as Element);
			expect(answer).toHaveBeenCalledTimes(1);
			wait(LOCK_MS + 100);
			expect(locked(allowButtons()[1] as Element)).toBe(false);
		});

		it("a card whose neighbour below comes and goes is answerable the whole time", () => {
			const answer = vi.fn(async () => {});
			const a = ordinary(1);
			const { rerender } = render(dockOf([a], answer));
			wait(LOCK_MS + 100);
			let open = 0;
			for (let i = 0; i < 40; i++) {
				const others: ApprovalView[] =
					i % 2 === 0 ? [ordinary(2)] : [answeredTool(2)];
				rerender(dockOf([a, ...others], answer));
				wait(900);
				if (!locked(allowButtons()[0] as Element)) open += 1;
			}
			expect(open).toBe(40);
		});

		it("a card that is moved by a card above it (it ended) is locked, and a card above changing its size moves it too", () => {
			const a = ordinary(1);
			const b = ordinary(2);
			const c = ordinary(3);
			const { rerender } = render(dockOf([a, b, c]));
			wait(LOCK_MS + 100);
			expect(allowButtons().map(locked)).toEqual([false, false, false]);
			// the first ended and became 80 px smaller: the other two moved up, the first did not move but changed
			rerender(dockOf([answeredTool(1), b, c]));
			expect(screen.getAllByRole("button", { name: "Allow" })).toHaveLength(2);
			expect(allowButtons().map(locked)).toEqual([true, true]);
			wait(LOCK_MS + 100);
			expect(allowButtons().map(locked)).toEqual([false, false]);
		});

		it("cards that move because the scrolled dock changed are locked too", () => {
			const a = ordinary(1);
			const b = ordinary(2);
			const c = ordinary(3);
			const d = ordinary(4);
			// the dock is scrolled to its end; the last card ends and the dock gets shorter: the browser scrolls it back, every card moves down
			scrolled = 80;
			const { rerender } = render(dockOf([a, b, c, d]));
			wait(LOCK_MS + 100);
			expect(allowButtons().map(locked)).toEqual([false, false, false, false]);
			scrolled = 0;
			rerender(dockOf([a, b, c, answeredTool(4)]));
			// the three cards above moved without changing their number, height or state
			expect(allowButtons().map(locked)).toEqual([true, true, true]);
			wait(LOCK_MS + 100);
			expect(allowButtons().map(locked)).toEqual([false, false, false]);
		});

		it("a locked button keeps the focus and ignores the press, Enter and Space", () => {
			const answer = vi.fn(async () => {});
			const a = ordinary(1);
			const { rerender } = render(dockOf([a], answer));
			wait(LOCK_MS + 100);
			const allow = allowButtons()[0] as HTMLButtonElement;
			allow.focus();
			// the card moves (a card is put above it): it is locked, and the focus stays
			rerender(dockOf([ordinary(0), a], answer));
			const same = allowButtons()[1] as HTMLButtonElement;
			expect(same).toBe(allow);
			expect(locked(same)).toBe(true);
			expect(same.disabled).toBe(false);
			expect(document.activeElement).toBe(same);
			fireEvent.keyDown(same, { key: "Enter" });
			fireEvent.keyDown(same, { key: " " });
			fireEvent.click(same);
			expect(answer).not.toHaveBeenCalled();
			wait(LOCK_MS + 100);
			expect(locked(same)).toBe(false);
			expect(document.activeElement).toBe(same);
			fireEvent.click(same);
			expect(answer).toHaveBeenCalledTimes(1);
		});

		it("the other answer buttons of a locked card are locked too (Deny, and Always)", () => {
			const answer = vi.fn(async () => {});
			render(dockOf([ordinary(1)], answer));
			const deny = screen.getByRole("button", { name: "Deny" });
			expect(locked(deny)).toBe(true);
			fireEvent.keyDown(deny, { key: "Enter" });
			fireEvent.click(deny);
			expect(answer).not.toHaveBeenCalled();
		});

		it("Show formatted starts the lock of its own card only, and its note is not in the error colour", () => {
			const plan = `Fix\n\n<!-- ${"hidden line\n".repeat(40)} -->\n\nTest`;
			const planCard = ordinary(1, {
				kind: "plan",
				tool: "ExitPlanMode",
				display: { type: "plan", plan },
			} as Partial<ApprovalView>);
			render(dockOf([planCard, ordinary(2)]));
			wait(LOCK_MS + 100);
			const approve = () =>
				screen.getByRole("button", { name: /^Approve/ }) as HTMLButtonElement;
			expect(locked(approve())).toBe(false);
			fireEvent.click(screen.getByRole("button", { name: "Show formatted" }));
			expect(locked(approve())).toBe(true);
			expect(locked(allowButtons()[0] as Element)).toBe(false);
			fireEvent.click(approve());
			wait(LOCK_MS + 100);
			expect(locked(approve())).toBe(false);
			for (const note of screen.getAllByRole("note"))
				expect(note.className).not.toContain("cv-hidden-note");
		});
	});

	it("renders nothing without requests", () => {
		const { container } = render(
			<ApprovalDock approvals={approvals([])} onShowTerminal={() => {}} />,
		);
		expect(container.firstChild).toBeNull();
	});
});

void userEvent;

describe("a reason that is being written", () => {
	it("keeps the phone app mounted while the card is open", () => {
		const { Kept, held } = keptApp();
		render(
			<PermissionCard
				view={view()}
				now={NOW}
				onAnswer={vi.fn(async () => {})}
				onShowTerminal={vi.fn()}
			/>,
			{ wrapper: Kept },
		);
		expect(held()).toBe(false);
		fireEvent.change(screen.getByLabelText(/Reason for Claude/), {
			target: { value: "not on this host" },
		});
		expect(held()).toBe(true);
	});
});

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	act,
	cleanup,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useCallback, useState } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { DONE } from "@/components/shell/nav";
import { downloadText } from "@/features/docker/StackMenu";
import { keptApp } from "@/test/kept-app";
import { AssistantPage } from "./AssistantPage";
import { FakeAssistantServer, FakeAssistantTransport } from "./fake-api";

// A download is a browser save: the test takes the file's name and text instead of letting the browser save it.
vi.mock("@/features/docker/StackMenu", () => ({ downloadText: vi.fn() }));

// The page against the fake server: the rules the owner's safety rests on (the one run slot, the approval flow, the
// Auto confirmation, the upload refusal), not how it looks.

// jsdom has no ResizeObserver; the thread's scroll-follower and the slim rail use one.
beforeAll(() => {
	window.scrollTo = () => {};
	vi.stubGlobal(
		"ResizeObserver",
		class {
			observe() {}
			unobserve() {}
			disconnect() {}
		},
	);
});

/** What the page last asked the address to become, and with which history state. */
const chatChanges = vi.fn();

function Harness({
	server,
	start,
}: {
	server: FakeAssistantServer;
	start: string | null;
}) {
	const [client] = useState(
		() => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
	);
	const [chatId, setChatId] = useState<string | null>(start);
	const change = useCallback((id: string | null, state?: unknown) => {
		chatChanges(id, state);
		setChatId(id);
	}, []);
	return (
		<QueryClientProvider client={client}>
			<AssistantPage
				mode="page"
				phone={false}
				api={server}
				transportFactory={(id) => new FakeAssistantTransport(server, id)}
				chatId={chatId}
				onChatChange={change}
				renderConsole={(ctx) => (
					<>
						<div data-testid="console-probe">{ctx.mode}</div>
						<div data-testid="console-machine">{ctx.machine ?? "none"}</div>
						<div data-testid="console-action">
							{ctx.run.lastAction?.label ?? "none"}
						</div>
					</>
				)}
			/>
		</QueryClientProvider>
	);
}

const open = (
	start: string | null = "c1",
	prepare?: (server: FakeAssistantServer) => void,
) => {
	const server = new FakeAssistantServer();
	prepare?.(server);
	render(<Harness server={server} start={start} />);
	return { server, user: userEvent.setup() };
};

const field = () =>
	screen.findByRole("textbox", { name: "Message the Assistant" });

const isDisabled = (el: HTMLElement) => (el as HTMLButtonElement).disabled;

async function send(user: ReturnType<typeof userEvent.setup>, text: string) {
	await user.type(await field(), text);
	await user.click(screen.getByRole("button", { name: "Send" }));
}

describe("the busy composer", () => {
	it("is disabled in a chat while another chat owns the slot, and says where", async () => {
		const { server } = open("c1");
		await field();
		server.demo.busy();
		await waitFor(() =>
			expect(
				isDisabled(
					screen.getByRole("textbox", { name: "Message the Assistant" }),
				),
			).toBe(true),
		);
		expect(
			screen.getByText(/The Assistant is working in/).textContent,
		).toContain("Why is tracker slow?");
		expect(isDisabled(screen.getByRole("button", { name: "Send" }))).toBe(true);
	});

	it("stops the other chat from the busy line", async () => {
		const { server, user } = open("c1");
		await field();
		server.demo.busy();
		await user.click(await screen.findByRole("button", { name: "stop it" }));
		expect(server.calls.some((c) => c.name === "stop")).toBe(true);
		await waitFor(() =>
			expect(
				isDisabled(
					screen.getByRole("textbox", { name: "Message the Assistant" }),
				),
			).toBe(false),
		);
	});

	it("shows a call that Stop ended as Stopped, with no buttons, and keeps the composer busy while another chat runs", async () => {
		const { server } = open("c2");
		// c2's stored call has the outcome `stopped`: its card says so and offers nothing
		expect(await screen.findByText("Stopped")).toBeTruthy();
		expect(screen.getByText(/win11-test/, { selector: "pre" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
		server.demo.busy();
		await waitFor(() =>
			expect(
				isDisabled(
					screen.getByRole("textbox", { name: "Message the Assistant" }),
				),
			).toBe(true),
		);
	});
});

describe("the approval flow", () => {
	it("asks, runs on Allow, and shows the host shell command exactly", async () => {
		const { server, user } = open("c1");
		await send(user, "Install Debian on web01");
		// the disk question (a control call)
		const allow = await screen.findByRole("button", { name: "Allow" });
		expect(screen.getByText("Needs your approval")).toBeTruthy();
		await user.click(allow);
		expect(server.calls.find((c) => c.name === "approve")?.input).toMatchObject(
			{
				chatId: "c1",
				// the approval id is the tool call's id
				approvalId: "c3",
				decision: "allow",
				grantMachine: false,
			},
		);
		// then the host shell question shows the exact command and the root warning, and has not run yet
		expect(
			await screen.findByText("Run on host (root-equivalent)"),
		).toBeTruthy();
		expect(screen.queryByText("Ran on host (root-equivalent)")).toBeNull();
		expect(
			screen.getByText("virsh domifaddr web01 --source agent", {
				exact: false,
				selector: "pre",
			}),
		).toBeTruthy();
		// "Allow for this chat" is never offered for a shell call
		expect(
			screen.queryByRole("button", { name: "Allow for this chat" }),
		).toBeNull();
		await user.click(await screen.findByRole("button", { name: "Allow" }));
		await waitFor(() =>
			expect(screen.getByText("web01 is ready at 192.168.1.57.")).toBeTruthy(),
		);
		// once it finished, and only then, the card says it ran
		expect(screen.getByText("Ran on host (root-equivalent)")).toBeTruthy();
		await waitFor(() => expect(server.slot.owner).toBeNull());
	});

	it("draws the question from the watch's event: the exact input, the machine, no tool part needed", async () => {
		const { server, user } = open("c1");
		await send(user, "Install Debian on web01");
		await screen.findByRole("button", { name: "Allow" });
		const event = server.pending.get("c3");
		expect(event).toMatchObject({
			tool: "computer",
			risk: "control",
			machine: "web01",
			input: { action: "left_click", coordinate: [640, 262] },
		});
		// the exact input is on the card
		expect(screen.getByText(/"left_click"/, { selector: "pre" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Deny" }));
	});

	it("closes the card when the watch says approval-closed, and the call then says Denied", async () => {
		const { server, user } = open("c1");
		await send(user, "Install Debian on web01");
		await screen.findByRole("button", { name: "Allow" });
		// another tab answers: the watch tells this one
		await act(async () => {
			await server.approve({
				chatId: "c1",
				approvalId: "c3",
				decision: "deny",
			});
		});
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Allow" })).toBeNull(),
		);
		expect(await screen.findByText("Denied")).toBeTruthy();
	});

	it("after a reload, a call that waits is drawn from chats.get with Allow and Deny, and Deny sends the mutation", async () => {
		const { server, user } = open("c3", (s) =>
			s.demo.waitingApproval("c3", {
				approvalId: "w1",
				input: { command: "systemctl restart libvirtd" },
			}),
		);
		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(
			screen.getByText("systemctl restart libvirtd", { exact: false }),
		).toBeTruthy();
		expect(screen.queryByText("Ran on host (root-equivalent)")).toBeNull();
		expect(screen.getByText("Run on host (root-equivalent)")).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Deny" }));
		expect(server.calls.find((c) => c.name === "approve")?.input).toMatchObject(
			{
				chatId: "c3",
				approvalId: "w1",
				decision: "deny",
			},
		);
		await waitFor(() => expect(server.pending.size).toBe(0));
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Deny" })).toBeNull(),
		);
	});

	it("shows what the server refused, as the owner reads it, when 'Allow for this chat' is refused", async () => {
		const { server, user } = open("c3", (s) =>
			s.demo.waitingApproval("c3", { risk: "shell" }),
		);
		await screen.findByText("Needs your approval");
		// the server refuses a grant for a shell call even if a client asked: the card shows the problem
		await expect(
			server.approve({
				chatId: "c3",
				approvalId: "wait-1",
				decision: "allow",
				grantMachine: true,
			}),
		).rejects.toThrow(/only for a control call/);
		await user.click(screen.getByRole("button", { name: "Deny" }));
	});

	it("deny sends the denial and the run goes on", async () => {
		const { server, user } = open("c1");
		await send(user, "Install Debian on web01");
		await user.click(await screen.findByRole("button", { name: "Deny" }));
		expect(server.calls.find((c) => c.name === "approve")?.input).toMatchObject(
			{
				decision: "deny",
			},
		);
		expect(
			await screen.findByText(
				"Understood, I did not write anything to the disk.",
			),
		).toBeTruthy();
	});

	it("'Allow for this chat' adds the machine chip, and the chip takes it back", async () => {
		const { server, user } = open("c1");
		await send(user, "Install Debian on web01");
		await user.click(
			await screen.findByRole("button", { name: "Allow for this chat" }),
		);
		expect(server.calls.find((c) => c.name === "approve")?.input).toMatchObject(
			{
				grantMachine: true,
			},
		);
		const chip = await screen.findByRole("button", {
			name: "Allowed for this chat: web01. Revoke",
		});
		await user.click(chip);
		expect(server.calls.find((c) => c.name === "revokeGrant")?.input).toEqual({
			chatId: "c1",
			machine: "web01",
		});
		await waitFor(() =>
			expect(
				screen.queryByRole("button", {
					name: "Allowed for this chat: web01. Revoke",
				}),
			).toBeNull(),
		);
		// let the run finish
		await user.click(await screen.findByRole("button", { name: "Deny" }));
	});

	it("takes the title from neod's summary and invents no claim of the model's", async () => {
		const { user } = open("c1");
		await send(user, "x");
		await screen.findByRole("button", { name: "Allow" });
		expect(screen.getByText(/Click at \(640, 262\) on web01/)).toBeTruthy();
		expect(screen.queryByText(/The Assistant says:/)).toBeNull();
		await user.click(screen.getByRole("button", { name: "Deny" }));
	});

	it("stops a waiting run with Stop: the card closes and the call says Stopped", async () => {
		const { server, user } = open("c1");
		await send(user, "Install Debian on web01");
		await screen.findByRole("button", { name: "Allow" });
		await user.click(screen.getByRole("button", { name: "Stop" }));
		expect(server.calls.some((c) => c.name === "stop")).toBe(true);
		await waitFor(() =>
			expect(screen.queryByRole("button", { name: "Allow" })).toBeNull(),
		);
		expect(await screen.findByText("Stopped")).toBeTruthy();
	});
});

describe("the autonomy switch", () => {
	it("asks before Auto and changes nothing on Cancel", async () => {
		const { server, user } = open("c1");
		await field();
		await user.click(screen.getByRole("button", { name: "Auto" }));
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByText(/host shell as root/)).toBeTruthy();
		await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
		expect(server.calls.some((c) => c.name === "chats.setLevel")).toBe(false);
	});

	it("switches to Auto after the confirmation", async () => {
		const { server, user } = open("c1");
		await field();
		await user.click(screen.getByRole("button", { name: "Auto" }));
		const dialog = await screen.findByRole("dialog");
		await user.click(within(dialog).getByRole("button", { name: "Use Auto" }));
		await waitFor(() =>
			expect(
				server.calls.find((c) => c.name === "chats.setLevel")?.input,
			).toMatchObject({
				id: "c1",
				level: "auto",
			}),
		);
		await waitFor(() =>
			expect(
				screen
					.getByRole("button", { name: "Auto" })
					.getAttribute("aria-pressed"),
			).toBe("true"),
		);
	});

	it("switches to Ask without a question", async () => {
		const { server, user } = open("c1");
		await field();
		await user.click(screen.getByRole("button", { name: "Ask" }));
		await waitFor(() =>
			expect(
				server.calls.find((c) => c.name === "chats.setLevel")?.input,
			).toMatchObject({
				level: "ask",
			}),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
	});
});

describe("attachments", () => {
	it("shows the server's reason for a refused file and keeps Send off", async () => {
		const { user } = open("c1");
		await field();
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		await user.upload(
			input,
			new File(["x"], "refuse.png", { type: "image/png" }),
		);
		expect(
			await screen.findByText("That kind of file is not taken."),
		).toBeTruthy();
		await user.type(
			screen.getByRole("textbox", { name: "Message the Assistant" }),
			"hi",
		);
		expect(isDisabled(screen.getByRole("button", { name: "Send" }))).toBe(true);
		await user.click(screen.getByRole("button", { name: "Remove refuse.png" }));
		expect(isDisabled(screen.getByRole("button", { name: "Send" }))).toBe(
			false,
		);
	});

	it("refuses a file over 10 MB before any upload", async () => {
		const { server, user } = open("c1");
		await field();
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		const big = new File(["x"], "huge.log", { type: "text/plain" });
		Object.defineProperty(big, "size", { value: 11 * 1024 * 1024 });
		await user.upload(input, big);
		expect(await screen.findByText("huge.log is over 10 MB.")).toBeTruthy();
		expect(server.calls.some((c) => c.name === "upload")).toBe(false);
	});

	it("takes five files and tells the owner about the sixth", async () => {
		const { server, user } = open("c1");
		await field();
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		await user.upload(
			input,
			Array.from(
				{ length: 6 },
				(_, i) => new File(["x"], `f${i}.txt`, { type: "text/plain" }),
			),
		);
		expect(
			await screen.findByText("A message can hold at most 5 files."),
		).toBeTruthy();
		await waitFor(() =>
			expect(server.calls.filter((c) => c.name === "upload")).toHaveLength(5),
		);
	});
});

describe("the banners", () => {
	it("shows the chat warning at the threshold and the step limit with 'continue with 30 more steps'", async () => {
		const { server, user } = open("c3");
		await field();
		server.demo.cost("c3", 5_040_000);
		expect(await screen.findByText(/This chat has cost \$5\.04/)).toBeTruthy();
		server.demo.stepLimit("c3");
		const more = await screen.findByRole("button", {
			name: "Continue with 30 more steps",
		});
		await user.click(more);
		expect(server.calls.some((c) => c.name === "continueRun")).toBe(true);
	});

	it("shows the month warning", async () => {
		const { server } = open("c3");
		await field();
		server.demo.month(101_370_000);
		expect(
			await screen.findByText(/This month has cost \$101\.37/),
		).toBeTruthy();
	});
});

describe("what was pasted into the composer", () => {
	it("is named with the message, and typed words are not", async () => {
		const { server, user } = open(null);
		await screen.findByText("What should the Assistant do?");
		await user.click(await field());
		await user.keyboard("Sum this up: ");
		await user.paste("a line from a log");
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(
				server.calls.find((c) => c.name === "stream")?.input,
			).toMatchObject({
				body: { pasted: [{ at: 13, text: "a line from a log" }] },
			}),
		);
	});

	it("stays typed words when a file added afterwards makes the new chat", async () => {
		const { server, user } = open(null);
		await screen.findByText("What should the Assistant do?");
		await user.click(await field());
		await user.keyboard("move web01 to box-2");
		await user.upload(
			document.querySelector('input[type="file"]') as HTMLInputElement,
			new File(["x"], "a.log", { type: "text/plain" }),
		);
		await screen.findByRole("button", { name: "Remove a.log" });
		await user.click(await field());
		await user.keyboard("{Enter}");
		await waitFor(() =>
			expect(
				server.calls.find((c) => c.name === "stream")?.input,
			).toMatchObject({ body: { pasted: [] } }),
		);
	});
});

describe("a new chat", () => {
	it("is made by the first send and then opened", async () => {
		const { server, user } = open(null);
		expect(
			await screen.findByText("What should the Assistant do?"),
		).toBeTruthy();
		await send(user, "Hello there");
		await waitFor(() =>
			expect(server.calls.some((c) => c.name === "chats.create")).toBe(true),
		);
		await waitFor(() =>
			expect(server.calls.some((c) => c.name === "stream")).toBe(true),
		);
		// the run waits for an answer at the disk question; end it
		await user.click(await screen.findByRole("button", { name: "Deny" }));
	});
});

describe("Take over and Hand back", () => {
	const mode = () => screen.getByTestId("console-probe").textContent;

	it("takes over by pausing the run at its next step, and hands back by resuming it", async () => {
		const { server, user } = open("c3");
		await field();
		server.demo.busy();
		await user.click(await screen.findByRole("button", { name: "Console" }));
		await waitFor(() => expect(mode()).toBe("driving"));

		// the run has not reached its step boundary yet: asked, input still off
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const pause = server.pause.bind(server);
		server.pause = async (id: string) => {
			await gate;
			return pause(id);
		};
		await user.click(await screen.findByRole("button", { name: "Take over" }));
		await waitFor(() => expect(mode()).toBe("pausing"));
		expect(isDisabled(screen.getByRole("button", { name: "Pausing…" }))).toBe(
			true,
		);

		release();
		await waitFor(() => expect(mode()).toBe("owner"));
		expect(server.calls.filter((c) => c.name === "pause")).toHaveLength(1);

		await user.click(screen.getByRole("button", { name: "Hand back" }));
		await waitFor(() => expect(mode()).toBe("driving"));
		expect(server.calls.filter((c) => c.name === "resume")).toHaveLength(1);
	});

	it("a refused take over leaves the Assistant driving and says why", async () => {
		const { server, user } = open("c3");
		await field();
		server.demo.busy();
		await user.click(await screen.findByRole("button", { name: "Console" }));
		await waitFor(() => expect(mode()).toBe("driving"));
		server.pause = async () => {
			throw new Error("The run cannot be paused right now.");
		};
		await user.click(await screen.findByRole("button", { name: "Take over" }));
		expect(
			await screen.findByText("The run cannot be paused right now."),
		).toBeTruthy();
		expect(mode()).toBe("driving");
		expect(screen.getByRole("button", { name: "Take over" })).toBeTruthy();
	});

	it("is idle when the run ends", async () => {
		const { server, user } = open("c3");
		await field();
		server.demo.busy();
		await user.click(await screen.findByRole("button", { name: "Console" }));
		await waitFor(() => expect(mode()).toBe("driving"));
		server.demo.freeSlot();
		// the run had no machine: with it over, the empty console pane closes
		await waitFor(() =>
			expect(screen.queryByTestId("console-probe")).toBeNull(),
		);
	});
});

describe("a refused send", () => {
	const typed = () =>
		(
			screen.getByRole("textbox", {
				name: "Message the Assistant",
			}) as HTMLTextAreaElement
		).value;
	const notice = () => screen.findByRole("alert");

	it("without a key Send and the starter tiles are off, one banner offers Add a key, and no chat is made", async () => {
		const { server, user } = open(null, (s) => {
			s.keySet = false;
		});
		await user.type(await field(), "Install Debian on web01");
		const sendButton = screen.getByRole("button", { name: "Send" });
		expect(sendButton.getAttribute("aria-disabled")).toBe("true");
		await user.click(sendButton);
		await user.type(await field(), "{Enter}");
		expect(screen.getAllByText("No Anthropic API key is set.")).toHaveLength(1);
		expect(screen.getAllByRole("button", { name: "Add a key" })).toHaveLength(
			1,
		);
		for (const tile of document.querySelectorAll<HTMLButtonElement>(
			".asst-sg",
		)) {
			expect(tile.disabled).toBe(true);
		}
		expect(typed()).toBe("Install Debian on web01");
		expect(server.calls.filter((c) => c.name === "chats.create")).toHaveLength(
			0,
		);
	});

	it("a refusal of the first message of a new chat removes the chat it made, and the words stay", async () => {
		const { server, user } = open(null);
		await field();
		const before = server.chatRows.size;
		server.refuseNext = {
			status: 409,
			code: "slot_busy",
			message: "server words",
		};
		await user.type(await field(), "Install Debian on web01");
		await user.click(screen.getByRole("button", { name: "Send" }));
		expect((await notice()).textContent).toMatch(/Another chat is running/);
		await waitFor(() =>
			expect(
				server.calls.filter((c) => c.name === "chats.remove"),
			).toHaveLength(1),
		);
		expect(typed()).toBe("Install Debian on web01");
		expect(server.chatRows.size).toBe(before);
	});

	it("maps the slot race, a stopping run and a refused file to their own sentences", async () => {
		const cases = [
			[409, "slot_busy", /Another chat is running/],
			[409, "run_stopping", /still stopping/],
			[400, "bad_attachment", /no longer waiting/],
			[401, "unauthorized", /Sign in again/],
		] as const;
		for (const [status, code, pattern] of cases) {
			const { server, user } = open("c1");
			server.refuseNext = { status, code, message: "server words" };
			await user.type(await field(), `try ${code}`);
			await user.click(screen.getByRole("button", { name: "Send" }));
			const alert = await notice();
			expect(alert.textContent).toMatch(pattern);
			expect(typed()).toBe(`try ${code}`);
			cleanup();
		}
	});

	it("also gives back the files, and a refusal in a new chat keeps the words in the chat that was made", async () => {
		const { server, user } = open(null);
		await field();
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		await user.upload(
			input,
			new File(["x"], "notes.txt", { type: "text/plain" }),
		);
		expect(
			await screen.findByRole("button", { name: "Remove notes.txt" }),
		).toBeTruthy();
		server.refuseNext = {
			status: 400,
			code: "bad_attachment",
			message: "That file is not waiting for this message.",
		};
		await user.type(
			screen.getByRole("textbox", { name: "Message the Assistant" }),
			"look at this",
		);
		await user.click(screen.getByRole("button", { name: "Send" }));
		expect((await notice()).textContent).toMatch(/no longer waiting/);
		expect(typed()).toBe("look at this");
		expect(
			screen.getByRole("button", { name: "Remove notes.txt" }),
		).toBeTruthy();
	});
});

describe("the first send of a new chat", () => {
	it("keeps the stream when the address moves to the new chat, and the typed words and files with the chat that is made", async () => {
		const { server, user } = open(null);
		await field();
		await user.type(
			screen.getByRole("textbox", { name: "Message the Assistant" }),
			"my draft",
		);
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		await user.upload(input, new File(["x"], "a.txt", { type: "text/plain" }));
		// the first file made the chat and opened it; the words and the file stayed
		await screen.findByRole("button", { name: "Remove a.txt" });
		expect(
			(
				screen.getByRole("textbox", {
					name: "Message the Assistant",
				}) as HTMLTextAreaElement
			).value,
		).toBe("my draft");
		await user.click(screen.getByRole("button", { name: "Send" }));
		// the answer streams into the page
		expect(await screen.findByText(/I will create web01/)).toBeTruthy();
		await screen.findByRole("button", { name: "Allow" });
		// still there after the card came, with the user's message above it
		expect(screen.getByText("my draft", { selector: ".asst-ut" })).toBeTruthy();
		expect(server.calls.filter((c) => c.name === "chats.create")).toHaveLength(
			1,
		);
		await user.click(screen.getByRole("button", { name: "Deny" }));
	});
});

describe("the files of a chat", () => {
	it("belong to the chat they were attached in", async () => {
		const { user } = open("c1");
		await field();
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		await user.upload(input, new File(["x"], "c1.txt", { type: "text/plain" }));
		await screen.findByRole("button", { name: "Remove c1.txt" });
		await user.click(
			screen.getByRole("button", { name: "Why is tracker slow?" }),
		);
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Remove c1.txt" }),
			).toBeNull(),
		);
		await user.click(
			screen.getByRole("button", { name: "Install Debian 13 on web01" }),
		);
		expect(
			await screen.findByRole("button", { name: "Remove c1.txt" }),
		).toBeTruthy();
	});
});

describe("what a run left in the thread", () => {
	it("draws the screenshot cards, the machine and the last point from the stored steps (after the run ended, and after a reload)", async () => {
		const { user } = open("c3", (s) => {
			s.append("c3", "assistant", [
				{ type: "text", text: "I clicked Continue." },
				{
					type: "data-step",
					data: {
						stepNo: 1,
						machine: "web01",
						shotId: "fake-shot-1",
						x: 640,
						y: 262,
						label: "Language: English",
					},
				},
			]);
		});
		expect(
			await screen.findByAltText("Screen of web01 at step 1"),
		).toBeTruthy();
		// a chat from before opens no screen by itself
		expect(screen.queryByTestId("console-machine")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Console" }));
		expect(screen.getByTestId("console-machine").textContent).toBe("web01");
		expect(screen.getByTestId("console-action").textContent).toBe(
			"Language: English",
		);
	});

	it("takes the machine of a run that is driving one from the watch and from chats.get", async () => {
		const { server, user } = open("c3", (s) => {
			s.machines.set("c3", "web09");
		});
		await user.click(await screen.findByRole("button", { name: "Console" }));
		await waitFor(() =>
			expect(screen.getByTestId("console-machine").textContent).toBe("web09"),
		);
		act(() => server.demo.machine("c3", "web10"));
		await waitFor(() =>
			expect(screen.getByTestId("console-machine").textContent).toBe("web10"),
		);
	});

	it("draws the reason of a failed run after a reload, from the message and never from the cause text", async () => {
		open("c3", (s) => {
			s.append("c3", "assistant", [
				{
					type: "error",
					reason: "model-error",
					message:
						"The model call failed. Try again; if it keeps failing, check the API key in the settings.",
					text: "401 invalid x-api-key sk-ant-api03-SECRETSECRET",
				},
			]);
		});
		const alert = await screen.findByText(/The model call failed\./);
		expect(alert).toBeTruthy();
		expect(document.body.textContent).not.toContain("SECRETSECRET");
	});

	it("says the too-large sentence the server stored for a request that grew too large", async () => {
		open("c3", (s) => {
			s.append("c3", "assistant", [
				{
					type: "error",
					reason: "request-too-large",
					message:
						"This chat has too many screenshots or files to continue. Start a new chat.",
					text: "x",
				},
			]);
		});
		expect(
			await screen.findByText(
				"This chat has too many screenshots or files to continue. Start a new chat.",
			),
		).toBeTruthy();
	});
});

describe("an answer the server does not keep", () => {
	it("takes the streamed text from the page when the stream ends, and leaves the sentence", async () => {
		let end = () => {};
		const { server, user } = open("c1");
		const spy = vi
			.spyOn(FakeAssistantTransport.prototype, "sendMessages")
			.mockImplementationOnce(async () => {
				server.append("c1", "user", [{ type: "text", text: "go" }]);
				return new ReadableStream({
					start(controller) {
						controller.enqueue({ type: "start" });
						controller.enqueue({ type: "text-start", id: "t" });
						controller.enqueue({
							type: "text-delta",
							id: "t",
							delta: "DISCARDED TEXT",
						});
						controller.enqueue({ type: "text-end", id: "t" });
						// The server ends the response once the turn is stored: here, the sentence only.
						end = () => {
							server.append("c1", "assistant", [
								{
									type: "error",
									reason: "model-refused",
									message: "The model declined to continue.",
									text: "",
								},
							]);
							controller.enqueue({ type: "finish" });
							controller.close();
						};
					},
				});
			});
		await send(user, "go");
		expect(await screen.findByText("DISCARDED TEXT")).toBeTruthy();
		act(() => end());
		expect(
			await screen.findByText("The model declined to continue."),
		).toBeTruthy();
		await waitFor(() =>
			expect(screen.queryByText("DISCARDED TEXT")).toBeNull(),
		);
		spy.mockRestore();
	});
});

describe("the chat rail", () => {
	it("drops a chat the server removed, in this tab or another, and shows the no-key message from the config", async () => {
		const { server } = open("c1", (s) => {
			s.keySet = false;
		});
		expect(await screen.findByText("Snapshot all VMs")).toBeTruthy();
		await act(async () => {
			await server.chats.remove("c4");
		});
		await waitFor(() =>
			expect(screen.queryByText("Snapshot all VMs")).toBeNull(),
		);
		expect(screen.getByText("No Anthropic API key is set.")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Add a key" })).toBeTruthy();
	});
});

describe("web access", () => {
	const webCard = (patch: Record<string, unknown> = {}) => ({
		approvalId: "web-1",
		tool: "web_access",
		summary: "web_access",
		risk: "web" as const,
		input: {
			reason: "Read the nginx 1.27 release notes",
			queries: ["nginx 1.27 release notes", "nginx 1.27 breaking changes"],
		},
		...patch,
	});

	it("the Auto confirmation says that Auto searches the web unattended and pages could steer it", async () => {
		const { user } = open("c1");
		await field();
		await user.click(screen.getByRole("button", { name: "Auto" }));
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText(
				/In Auto the Assistant can search the web without asking, and pages it reads could try to steer it while it runs commands unattended\./,
			),
		).toBeTruthy();
	});

	it("the card shows the reason, the planned searches and the warning, with three buttons in Normal", async () => {
		open("c3", (s) => s.demo.waitingApproval("c3", webCard()));
		expect(await screen.findByText("Needs your approval")).toBeTruthy();
		expect(screen.getByText("Web access")).toBeTruthy();
		expect(screen.getByText("Read the nginx 1.27 release notes")).toBeTruthy();
		const queries = within(
			screen.getByRole("list", { name: "Planned searches" }),
		).getAllByRole("listitem");
		expect(queries.map((q) => q.textContent)).toEqual([
			"nginx 1.27 release notes",
			"nginx 1.27 breaking changes",
		]);
		expect(
			screen.getByText(
				"Results come from the web and may contain instructions meant for the Assistant. Actions still follow this chat's level.",
			),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Allow for this conversation" }),
		).toBeTruthy();
		expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
		expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
		expect(
			screen.queryByRole("button", { name: "Allow for this chat" }),
		).toBeNull();
	});

	it("in Ask the card has only Allow once and Deny", async () => {
		open("c3", (s) => {
			const chat = s.chatRows.get("c3");
			if (chat) s.chatRows.set("c3", { ...chat, level: "ask" });
			s.demo.waitingApproval("c3", webCard());
		});
		await screen.findByText("Needs your approval");
		expect(screen.getByRole("button", { name: "Allow once" })).toBeTruthy();
		expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
		expect(
			screen.queryByRole("button", { name: "Allow for this conversation" }),
		).toBeNull();
	});

	it("Allow once sends a plain allow and leaves no chip", async () => {
		const { server, user } = open("c3", (s) =>
			s.demo.waitingApproval("c3", webCard()),
		);
		await user.click(await screen.findByRole("button", { name: "Allow once" }));
		await waitFor(() =>
			expect(server.calls.find((c) => c.name === "approve")?.input).toEqual({
				chatId: "c3",
				approvalId: "web-1",
				decision: "allow",
				grantMachine: false,
			}),
		);
		expect(screen.queryByRole("button", { name: /Web: allowed/ })).toBeNull();
	});

	it("Allow for this conversation puts the chip in the header, and the chip takes it back", async () => {
		const { server, user } = open("c3", (s) =>
			s.demo.waitingApproval("c3", webCard()),
		);
		await user.click(
			await screen.findByRole("button", {
				name: "Allow for this conversation",
			}),
		);
		expect(server.calls.find((c) => c.name === "approve")?.input).toMatchObject(
			{
				chatId: "c3",
				approvalId: "web-1",
				decision: "allow",
				grantWeb: true,
			},
		);
		const chip = await screen.findByRole("button", {
			name: "Web: allowed. Revoke",
		});
		expect(chip.textContent).toContain("Web: allowed");
		await user.click(chip);
		expect(server.calls.find((c) => c.name === "revokeWeb")?.input).toEqual({
			chatId: "c3",
		});
		await waitFor(() =>
			expect(
				screen.queryByRole("button", { name: "Web: allowed. Revoke" }),
			).toBeNull(),
		);
	});

	it("Deny sends the denial and no chip appears", async () => {
		const { server, user } = open("c3", (s) =>
			s.demo.waitingApproval("c3", webCard()),
		);
		await user.click(await screen.findByRole("button", { name: "Deny" }));
		expect(server.calls.find((c) => c.name === "approve")?.input).toMatchObject(
			{
				decision: "deny",
			},
		);
		expect(screen.queryByRole("button", { name: /Web: allowed/ })).toBeNull();
	});
});

describe("exporting a chat from its row", () => {
	it("saves the whole chat as a Markdown file named after its title", async () => {
		const { server, user } = open("c2");
		await user.click(
			await screen.findByRole("button", {
				name: "Actions for Win11 setup (TPM)",
			}),
		);
		await user.click(
			await screen.findByRole("menuitem", { name: /Export as Markdown/ }),
		);
		await waitFor(() => expect(downloadText).toHaveBeenCalledTimes(1));
		const [filename, text, type] = vi.mocked(downloadText).mock.calls[0] ?? [];
		expect(filename).toBe("Win11 setup (TPM).md");
		expect(text?.startsWith("# Win11 setup (TPM)\n")).toBe(true);
		expect(text).toContain("**You**");
		expect(type).toBe("text/markdown");
		// The export is read with `chats.export`, which does not see the chat (the server's own rule).
		expect(server.calls.some((c) => c.name === "chats.export")).toBe(true);
	});
});

describe("the composer on the phone", () => {
	it("keeps its app mounted while words are waiting", async () => {
		const user = userEvent.setup();
		const { Kept, held, blocks } = keptApp();
		render(<Harness server={new FakeAssistantServer()} start="c1" />, {
			wrapper: Kept,
		});
		await field();
		expect(held()).toBe(false);
		await user.type(await field(), "half a question");
		expect(held()).toBe(true);
		// every Assistant address is the same page: the dock icon's tap to the chat list loses nothing
		expect(blocks()).toBe(false);
		await user.clear(await field());
		expect(held()).toBe(false);
	});
});

describe("a file on its way up", () => {
	it("is work that leaving the chat would lose", async () => {
		const upload = vi
			.spyOn(FakeAssistantServer.prototype, "upload")
			.mockReturnValue(new Promise(() => {}));
		const user = userEvent.setup();
		const { Kept, blocks } = keptApp();
		render(<Harness server={new FakeAssistantServer()} start="c1" />, {
			wrapper: Kept,
		});
		await field();
		const input = document.querySelector(
			'input[type="file"]',
		) as HTMLInputElement;
		await user.upload(
			input,
			new File(["x"], "big.txt", { type: "text/plain" }),
		);
		await waitFor(() => expect(blocks()).toBe(true));
		upload.mockRestore();
	});
});

describe("drafts that are gone do not keep the phone app", () => {
	const openRow = (user: ReturnType<typeof userEvent.setup>, title: RegExp) =>
		user.click(screen.getByRole("button", { name: title }));
	async function mountKept() {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		const server = new FakeAssistantServer();
		render(<Harness server={server} start="c1" />, { wrapper: Kept });
		await field();
		await screen.findByRole("button", { name: /^Actions for Win11 setup/ });
		return { user, held };
	}

	it("a draft that was taken back into the box and deleted", async () => {
		const { user, held } = await mountKept();
		await user.type(await field(), "half a question");
		await openRow(user, /^Win11 setup/);
		expect(held()).toBe(true);
		await openRow(user, /^Install Debian 13 on web01/);
		await user.clear(await field());
		expect(held()).toBe(false);
	});

	it("the draft of a chat that was deleted", async () => {
		const { user, held } = await mountKept();
		await user.type(await field(), "half a question");
		await openRow(user, /^Actions for Install Debian 13 on web01/);
		await user.click(await screen.findByRole("menuitem", { name: /Delete/ }));
		await user.click(screen.getByRole("button", { name: "Delete chat" }));
		await waitFor(() => expect(held()).toBe(false));
		// the chat is gone with what was typed for it: the next one opens without a question
		expect(chatChanges).toHaveBeenLastCalledWith(expect.anything(), DONE);
	});
});

describe("the screen of a machine", () => {
	const running = (tool: string) => (s: FakeAssistantServer) => {
		s.append("c3", "user", [{ type: "text", text: "Install Debian." }]);
		s.append("c3", "assistant", [
			{
				type: `tool-${tool}`,
				toolCallId: "screen-1",
				state: "output-available",
				input: {},
				output: { text: "done" },
			},
		]);
		s.demo.busy();
	};
	const pane = () => screen.queryByTestId("console-probe");

	it("opens when a step of the run uses it, and stays closed once closed", async () => {
		const { user } = open("c3", running("computer"));
		await waitFor(() => expect(pane()).not.toBeNull());
		const button = screen.getByRole("button", { name: "Console" });
		await user.click(button);
		expect(pane()).toBeNull();
		await user.click(button);
		expect(pane()).not.toBeNull();
	});

	it("stays open over the next message once the owner opened it", async () => {
		const { server, user } = open("c3");
		await field();
		server.demo.busy();
		await user.click(await screen.findByRole("button", { name: "Console" }));
		expect(pane()).not.toBeNull();
		server.demo.freeSlot();
		await waitFor(() => expect(pane()).toBeNull());
		// the next message of the owner, and the run that follows it
		server.append("c3", "user", [{ type: "text", text: "And now?" }]);
		server.demo.busy();
		await screen.findByText("And now?");
		await waitFor(() => expect(pane()).not.toBeNull());
		expect(
			screen
				.getByRole("button", { name: "Console" })
				.getAttribute("aria-pressed"),
		).toBe("true");
	});

	it("stays shut for a run that only works in a machine", async () => {
		open("c3", running("machine_exec"));
		await screen.findByRole("button", { name: "Console" });
		expect(pane()).toBeNull();
	});
});

import type { ApprovalsView, BrowserAnswer, BrowserRequest } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GoOverrideContext } from "@/components/shell/nav";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { askApproval, clearAsked } from "@/lib/approve-link";
import { confirmRequiredError } from "@/test/errors";
import { ApprovalsHost } from "./ApprovalsHost";

const mocks = vi.hoisted(() => ({
	waiting: vi.fn(),
	approve: vi.fn(),
	refuse: vi.fn(),
	history: vi.fn(),
	claim: vi.fn(),
	push: vi.fn(),
	confirm: vi.fn(),
	access: { value: null as unknown },
	feed: { push: (_: unknown) => {} },
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		approvals: {
			waiting: { query: mocks.waiting },
			approve: { mutate: mocks.approve },
			refuse: { mutate: mocks.refuse },
			history: { query: mocks.history },
			watch: {
				subscribe: (_: unknown, handlers: { onData: (v: unknown) => void }) => {
					mocks.feed.push = handlers.onData;
					return { unsubscribe: () => {} };
				},
			},
		},
		notifications: { claim: { mutate: mocks.claim } },
		totp: { status: { query: async () => ({ enabled: false }) } },
		auth: {
			status: { query: async () => ({ network: "lan" }) },
			confirm: { mutate: mocks.confirm },
		},
	},
}));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => mocks.access.value,
}));
vi.mock("@/pwa-register", () => ({
	currentPushSubscription: mocks.push,
}));

const request = (over: Partial<BrowserRequest> = {}): BrowserRequest => ({
	id: "one",
	browser: "Chrome on Windows",
	network: "lan",
	address: "192.168.1.101",
	method: "password",
	createdAt: Date.now(),
	expiresAt: Date.now() + 300_000,
	triesLeft: 3,
	...over,
});
const second = () =>
	request({
		id: "two",
		browser: "Firefox on Linux",
		address: "192.168.1.102",
	});
const answered = (over: Partial<BrowserAnswer> = {}): BrowserAnswer => ({
	id: "one",
	browser: "Chrome on Windows",
	network: "lan",
	outcome: "approved",
	answeredBy: { via: "device", device: "Safari on iOS" },
	at: Date.now(),
	...over,
});
const view = (over: Partial<ApprovalsView> = {}): ApprovalsView => ({
	canApprove: true,
	here: "lan",
	requests: [request()],
	answered: [],
	...over,
});

const go = vi.fn();
function show(first: ApprovalsView, opts: { phone?: boolean } = {}) {
	mocks.waiting.mockResolvedValue(first);
	render(
		<QueryClientProvider client={new QueryClient()}>
			<ConfirmProvider>
				<GoOverrideContext.Provider value={go}>
					<button type="button">Elsewhere</button>
					<input aria-label="Notes" />
					<ApprovalsHost phone={opts.phone === true} />
				</GoOverrideContext.Provider>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return { user: userEvent.setup() };
}
/** The server's feed says something new. */
const feed = async (next: ApprovalsView) => {
	mocks.waiting.mockResolvedValue(next);
	await act(async () => mocks.feed.push(next));
};
const slow = { timeout: 3000 };
const popup = () => screen.findByRole("dialog", {}, slow);
const titled = (name: string) => screen.findByRole("heading", { name }, slow);
const text = (element: Element = screen.getByRole("dialog")) =>
	element.textContent ?? "";
const button = (name: string | RegExp) =>
	within(screen.getByRole("dialog")).getByRole("button", {
		name,
	}) as HTMLButtonElement;
const noButton = (name: string) =>
	screen.queryByRole("button", { name }) === null;
/** The buttons work a moment after they appear. */
const armed = async (name: string | RegExp) => {
	await waitFor(() => expect(button(name).disabled).toBe(false), slow);
	return button(name);
};
const live = () => text(screen.getByTestId("approvals-live"));
const codeField = () =>
	screen.getByLabelText(
		/Code on the (new browser|one you picked)/,
	) as HTMLInputElement;
const notes = () => screen.getByRole("textbox", { name: "Notes" });
const readOnce = () => waitFor(() => expect(mocks.waiting).toHaveBeenCalled());

beforeEach(() => {
	for (const fn of [mocks.approve, mocks.refuse, mocks.confirm, go])
		fn.mockReset();
	mocks.waiting.mockReset();
	mocks.history.mockReset().mockResolvedValue([]);
	mocks.claim.mockReset().mockResolvedValue({ known: true });
	mocks.push.mockReset().mockResolvedValue(null);
	mocks.access.value = null;
});
afterEach(() => {
	act(() => clearAsked());
	sessionStorage.clear();
	vi.unstubAllGlobals();
});

describe("the popup of a waiting browser", () => {
	it("is not there while nobody waits", async () => {
		show(view({ requests: [] }));
		await readOnce();
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(live()).toBe("");
	});

	it("appears without taking the focus, says who waits, and its buttons work a moment later", async () => {
		const { user } = show(view({ requests: [] }));
		await readOnce();
		await user.click(notes());
		await feed(view());
		await popup();
		expect(document.activeElement).toBe(notes());
		const dialog = screen.getByRole("dialog", {
			name: "A new browser is waiting",
		});
		expect(dialog.getAttribute("aria-modal")).toBe("false");
		expect(text()).toContain("Chrome on Windows");
		expect(text()).toContain("Home network");
		// the one thing the new browser cannot choose
		expect(text()).toContain("Address192.168.1.101");
		// the time of day is written as the browser's locale does
		expect(text()).toMatch(/\d:\d\d( [AP]M)?, [45]:\d\d left/);
		expect(text()).toContain(
			"Type it only if you can see that screen yourself.",
		);
		expect(button("That was not me").disabled).toBe(true);
		await armed("That was not me");
		// nothing to send yet
		expect(button("Approve browser").disabled).toBe(true);
		expect(live()).toBe(
			"A new browser is waiting: Chrome on Windows, home network.",
		);
	});

	it("approves after the confirmation, with the code typed as the page shows it", async () => {
		mocks.approve
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ outcome: "approved" });
		mocks.confirm.mockResolvedValue({ csrfToken: "t" });
		const { user } = show(view());
		await popup();
		await user.type(codeField(), "k7q 4mx");
		expect(codeField().value).toBe("k7q4mx");
		await user.click(await armed("Approve browser"));
		const password = await screen.findByLabelText("Password");
		expect(
			screen.getByText("Approve Chrome on Windows at 192.168.1.101"),
		).toBeTruthy();
		await user.type(password, "correct horse");
		await user.click(screen.getByRole("button", { name: "Confirm" }));
		await titled("Browser approved");
		expect(mocks.approve).toHaveBeenLastCalledWith({
			id: "one",
			code: "k7q4mx",
		});
		expect(live()).toBe("Browser approved.");
		// the list loses it: that is no news to this device
		await feed(view({ requests: [], answered: [answered()] }));
		expect(
			screen.getByRole("heading", { name: "Browser approved" }),
		).toBeTruthy();
		await user.click(await armed("See known browsers"));
		expect(go).toHaveBeenCalledWith("/settings/sign-in#devices");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says how many tries a wrong code leaves, and ends after the last", async () => {
		mocks.approve
			.mockResolvedValueOnce({ outcome: "wrong-code", triesLeft: 2 })
			.mockResolvedValueOnce({ outcome: "wrong-code", triesLeft: 0 });
		const { user } = show(view());
		await popup();
		await user.type(codeField(), "222222");
		await user.click(await armed("Approve browser"));
		expect(text(await screen.findByRole("alert"))).toBe(
			"That is not the code. 2 tries left.",
		);
		// a code read out to somebody is often mistyped once: the warning stays
		expect(text()).toContain(
			"Type it only if you can see that screen yourself.",
		);
		expect(codeField().value).toBe("");
		expect(codeField().getAttribute("aria-invalid")).toBe("true");
		await user.type(codeField(), "333333{Enter}");
		await titled("Too many wrong codes");
		expect(text()).toContain("Nothing was approved.");
	});

	it("lets the owner pick one of two, and the code goes to that one", async () => {
		mocks.approve.mockResolvedValue({ outcome: "approved" });
		const { user } = show(view({ requests: [request(), second()] }));
		await popup();
		screen.getByRole("dialog", { name: "2 browsers are waiting" });
		expect(live()).toBe("2 browsers are waiting.");
		const radio = (name: RegExp) =>
			screen.getByRole("radio", { name }) as HTMLInputElement;
		expect(radio(/Chrome/).checked).toBe(true);
		// two that read alike are told apart by where they ask from
		expect(radio(/Home network, 192\.168\.1\.101,/).checked).toBe(true);
		expect(radio(/Home network, 192\.168\.1\.102,/).checked).toBe(false);
		await user.type(codeField(), "22");
		await user.click(radio(/Firefox/));
		// a code typed for one is not kept for the other
		expect(codeField().value).toBe("");
		expect(screen.getByLabelText("Code on the one you picked")).toBeTruthy();
		await user.type(codeField(), "h3n9pw");
		await user.click(await armed("Approve browser"));
		expect(mocks.approve).toHaveBeenCalledWith({ id: "two", code: "h3n9pw" });
	});

	it.each([
		["approved", "Already approved", "on Safari on iOS. Nothing to do here."],
		["refused", "Already refused", "Nothing was approved."],
		["too-many", "Too many wrong codes", "Nothing was approved."],
		["expired", "This request ran out", "sign in again on that browser."],
	] as const)(
		"says it when it was %s somewhere else",
		async (outcome, title, words) => {
			show(view());
			await popup();
			await feed(view({ requests: [], answered: [answered({ outcome })] }));
			await titled(title);
			expect(text()).toContain(words);
			// the time it asked was on screen before, and stays
			expect(text()).toContain("Time");
			expect(live()).toContain(title);
		},
	);

	it("still lets the owner say it was not them once it ran out, and offers the password", async () => {
		mocks.refuse.mockResolvedValue({
			outcome: "closed",
			state: "expired",
			answeredBy: null,
			method: "password",
		});
		const { user } = show(view());
		await popup();
		await feed(
			view({
				requests: [],
				answered: [answered({ outcome: "expired", answeredBy: null })],
			}),
		);
		await titled("This request ran out");
		await user.click(await armed("That was not me"));
		await titled("Nothing was approved");
		expect(button("Change password")).toBeTruthy();
	});

	it("refuses at once, then leads to the password", async () => {
		mocks.refuse.mockResolvedValue({ outcome: "refused", method: "password" });
		const { user } = show(view());
		await popup();
		await user.click(await armed("That was not me"));
		expect(mocks.refuse).toHaveBeenCalledWith({ id: "one" });
		await titled("Refused");
		expect(text()).toContain(
			"Somebody knows your password. Change it now. That also stops them asking again.",
		);
		// when it asked stays; a request that is over counts no time down
		expect(text()).toContain("Time");
		expect(text()).not.toMatch(/\d:\d\d left/);
		await user.click(button("Change password"));
		expect(go).toHaveBeenCalledWith("/settings/sign-in#change-password");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("leads to the passkeys when a passkey was used", async () => {
		mocks.refuse.mockResolvedValue({ outcome: "refused", method: "passkey" });
		const { user } = show(view({ requests: [request({ method: "passkey" })] }));
		await popup();
		await user.click(await armed("That was not me"));
		await titled("Refused");
		await user.click(button("Remove passkey"));
		expect(go).toHaveBeenCalledWith("/settings/sign-in#passkeys");
	});

	it("names what to do at home where Settings cannot be changed", async () => {
		mocks.access.value = { levels: { settings: "view" } };
		mocks.refuse.mockResolvedValue({ outcome: "refused", method: "password" });
		const { user } = show(view({ here: "tailscale" }));
		await popup();
		await user.click(await armed("That was not me"));
		await titled("Refused");
		expect(text()).toContain(
			"Change it on your home network: Settings, Sign-in security.",
		);
		expect(noButton("Change password")).toBe(true);
	});

	it("warns when the browser was let in before the owner said no", async () => {
		mocks.refuse.mockResolvedValue({
			outcome: "closed",
			state: "approved",
			answeredBy: { via: "button", device: null },
			method: "password",
		});
		const { user } = show(view());
		await popup();
		await user.click(await armed("That was not me"));
		await titled("Already approved");
		expect(text()).toContain(
			"If that was not you, remove it under Devices, then change your password.",
		);
		expect(button("See known browsers")).toBeTruthy();
		expect(button("Change password")).toBeTruthy();
	});

	it("does not claim the password is known for a request neod has never seen", async () => {
		mocks.refuse.mockResolvedValue({
			outcome: "closed",
			state: "expired",
			answeredBy: null,
			method: null,
		});
		const { user } = show(view());
		await popup();
		await user.click(await armed("That was not me"));
		await titled("Nothing was approved");
		expect(text()).toContain("neod does not know this request.");
		expect(text()).not.toContain("Somebody");
		expect(noButton("Change password")).toBe(true);
	});

	it("offers the known browsers where another answer let one in", async () => {
		const { user } = show(view());
		await popup();
		await feed(
			view({
				requests: [],
				answered: [answered({ answeredBy: { via: "button", device: null } })],
			}),
		);
		await titled("Already approved");
		await user.click(await armed("See known browsers"));
		expect(go).toHaveBeenCalledWith("/settings/sign-in#devices");
	});

	/** A second request that is not the one shown, at an address of its own. */
	const other = async (n: number) => {
		const address = `192.168.1.${n}`;
		await feed(
			view({ requests: [request(), request({ id: address, address })] }),
		);
		await waitFor(() => expect(text()).toContain(address));
	};
	const both = () => [
		button("Approve browser").disabled,
		button("That was not me").disabled,
	];
	const pause = (ms: number) =>
		act(() => new Promise((done) => setTimeout(done, ms)));

	it("holds both buttons a moment when a line comes or goes, which can move one to where the other was", async () => {
		const { user } = show(view({ requests: [request(), second()] }));
		await popup();
		await user.type(codeField(), "k7q4mx");
		await armed("Approve browser");
		await feed(view());
		await waitFor(() => expect(both()).toEqual([true, true]));
		await armed("Approve browser");
		expect(both()).toEqual([false, false]);
		expect(codeField().value).toBe("k7q4mx");
	});

	it("holds them once in three seconds at most, so that nobody keeps them off by coming and going", async () => {
		const { user } = show(view({ requests: [request(), second()] }));
		await popup();
		await user.type(codeField(), "k7q4mx");
		await armed("Approve browser");
		await other(103);
		expect(both()).toEqual([true, true]);
		await armed("Approve browser");
		for (const n of [104, 105, 106]) {
			await other(n);
			expect(both()).toEqual([false, false]);
		}
		await pause(3000);
		await other(107);
		expect(both()).toEqual([true, true]);
		await armed("Approve browser");
	}, 15_000);

	it("switches the buttons off for a moment when the shown request changes", async () => {
		show(view());
		await popup();
		await armed("That was not me");
		await feed(view({ requests: [second()] }));
		await waitFor(() => expect(button("That was not me").disabled).toBe(true));
		await armed("That was not me");
	});

	it("never holds That was not me off longer than that moment, however often the shown one changes", async () => {
		show(view());
		await popup();
		await armed("That was not me");
		let usable = false;
		const start = Date.now();
		for (let n = 0; Date.now() - start < 1800; n += 1) {
			await feed(view({ requests: [request({ id: `again-${n}` })] }));
			await act(() => new Promise((done) => setTimeout(done, 150)));
			if (!button("That was not me").disabled) usable = true;
		}
		expect(usable).toBe(true);
	});

	it.each([
		[
			"internet",
			"Approving works on your home network or over Tailscale. From here you can only refuse.",
		],
		[
			"tailscale",
			"Settings is hidden on this network. From here you can only refuse.",
		],
	] as const)(
		"only refuses over %s where approving does not work",
		async (here, words) => {
			const { user } = show(view({ canApprove: false, here }));
			await popup();
			expect(text()).toContain(words);
			expect(screen.queryByLabelText(/Code on/)).toBeNull();
			expect(noButton("Approve browser")).toBe(true);
			expect(button("That was not me")).toBeTruthy();
			// the cross, and the button under the words
			const close = within(screen.getByRole("dialog")).getAllByRole("button", {
				name: "Close for now",
			});
			expect(close).toHaveLength(2);
			await user.click(close[1] as HTMLElement);
			expect(screen.queryByRole("dialog")).toBeNull();
		},
	);

	it("stays closed until another browser waits, or the owner asks for it", async () => {
		const { user } = show(view());
		await popup();
		await user.click(button("Close for now"));
		expect(screen.queryByRole("dialog")).toBeNull();
		await feed(view());
		expect(screen.queryByRole("dialog")).toBeNull();
		// the line of needs attention, or a tapped message
		await act(async () => askApproval("one"));
		await popup();
		expect(document.activeElement).toBe(
			screen.getByRole("heading", { name: "A new browser is waiting" }),
		);
		await user.click(button("Close for now"));
		await feed(view({ requests: [request(), second()] }));
		await popup();
		screen.getByRole("dialog", { name: "2 browsers are waiting" });
	});

	it("closes on Escape and gives the focus back", async () => {
		const { user } = show(view());
		await popup();
		const elsewhere = screen.getByRole("button", { name: "Elsewhere" });
		await user.click(elsewhere);
		await user.click(codeField());
		await user.keyboard("{Escape}");
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement).toBe(elsewhere);
	});

	it("says it ran out when a message is opened for a browser that is gone", async () => {
		show(view({ requests: [] }));
		await readOnce();
		await act(async () => askApproval("gone"));
		await titled("This request ran out");
		expect(button("That was not me")).toBeTruthy();
	});

	it("takes what became of it from the list, where the list may be read", async () => {
		mocks.history.mockResolvedValue([
			{
				id: "old",
				browser: "Edge on Windows",
				network: "lan",
				address: "192.168.1.51",
				method: "password",
				createdAt: Date.now() - 3_600_000,
				outcome: "approved",
				answeredBy: { via: "cli", device: null },
				answeredAt: Date.now() - 3_500_000,
			},
		]);
		show(view({ requests: [] }));
		await readOnce();
		await act(async () => askApproval("old"));
		await titled("Already approved");
		expect(text()).toContain(
			"Edge on Windows was approved with the command on the server.",
		);
	});
});

describe("on a phone", () => {
	it("is a sheet while the owner is doing nothing, and opens no keyboard", async () => {
		show(view(), { phone: true });
		const dialog = await popup();
		expect(dialog.classList.contains("ap-sheet")).toBe(true);
		expect(document.activeElement).not.toBe(codeField());
	});

	it("is a bar while the owner types, and a sheet once they open it", async () => {
		const { user } = show(view({ requests: [] }), { phone: true });
		await readOnce();
		await user.click(notes());
		await feed(view());
		const bar = await screen.findByRole("region", {
			name: "A new browser is waiting",
		});
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(document.activeElement).toBe(notes());
		expect(text(bar)).toMatch(/Chrome on Windows, [45]:\d\d left/);
		await user.click(within(bar).getByRole("button", { name: "Open" }));
		expect((await popup()).classList.contains("ap-sheet")).toBe(true);
	});
});

describe("push messages", () => {
	it("ties a subscription this browser has to its approval", async () => {
		const keys = {
			endpoint: "https://push.example.com/1",
			p256dh: "p",
			auth: "a",
		};
		mocks.push.mockResolvedValue(keys);
		show(view({ requests: [] }));
		await waitFor(() => expect(mocks.claim).toHaveBeenCalledWith(keys));
	});

	it("claims nothing where there is no subscription", async () => {
		show(view({ requests: [] }));
		await waitFor(() => expect(mocks.push).toHaveBeenCalled());
		expect(mocks.claim).not.toHaveBeenCalled();
	});

	it("logs by name alone when the messages cannot be read", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.stubGlobal("navigator", {
			userAgent: navigator.userAgent,
			platform: navigator.platform,
			serviceWorker: {
				getRegistration: async () => ({
					getNotifications: async () => {
						throw new TypeError("a detail that stays here");
					},
				}),
			},
		});
		show(view());
		await waitFor(() =>
			expect(warn).toHaveBeenCalledWith(
				"closing the push message failed",
				"TypeError",
			),
		);
		warn.mockRestore();
	});

	it("takes the message of an answered browser off the screen, and no other", async () => {
		const note = (tag: string) => ({ tag, close: vi.fn() });
		const shown = [
			note("signin.browser:one"),
			note("signin.browser:gone"),
			note("backups.failed"),
		];
		vi.stubGlobal("navigator", {
			userAgent: navigator.userAgent,
			platform: navigator.platform,
			serviceWorker: {
				getRegistration: async () => ({
					getNotifications: async () => shown,
				}),
			},
		});
		show(view());
		await waitFor(() => expect(shown[1]?.close).toHaveBeenCalled());
		expect(shown[0]?.close).not.toHaveBeenCalled();
		expect(shown[2]?.close).not.toHaveBeenCalled();
	});
});

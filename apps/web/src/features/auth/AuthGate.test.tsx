import {
	focusManager,
	QueryClient,
	QueryClientProvider,
	useQuery,
} from "@tanstack/react-query";
import {
	createMemoryHistory,
	createRootRoute,
	createRoute,
	createRouter,
	RouterProvider,
} from "@tanstack/react-router";
import {
	act,
	fireEvent,
	render,
	screen,
	waitFor,
	within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TRPCClientError } from "@trpc/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/ui/dialog";
import { useDesktopKeyboard } from "@/features/desktop/keyboard";
import { usePasteToDrop } from "@/features/drop/DropZone";
import { markLoggedOut, setCsrfToken } from "@/lib/session";
import { announceSignedOut } from "@/lib/signed-out";
import { useInFront } from "@/lib/visible-interval";
import { AuthGate } from "./AuthGate";
import { LOGGED_OUT_KEY } from "./logout";

const mocks = vi.hoisted(() => ({
	me: vi.fn(),
	features: vi.fn(),
	status: vi.fn(),
	login: vi.fn(),
	mine: vi.fn(),
	reconnect: vi.fn(),
	poll: vi.fn(),
	shortcut: vi.fn(),
	pasted: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		auth: {
			me: { query: mocks.me },
			status: { query: mocks.status },
			login: { mutate: mocks.login },
		},
		features: { list: { query: mocks.features } },
		access: { mine: { query: mocks.mine } },
	},
	reconnectLive: mocks.reconnect,
}));

/** The desktop's shortcuts and a Drop window's paste, as the desktop installs them (listeners on the document). */
function PageListeners() {
	useDesktopKeyboard({
		platform: "mac",
		capture: () => false,
		onAction: mocks.shortcut,
		onRelease: () => {},
	});
	usePasteToDrop({ onText: mocks.pasted, onFiles: mocks.pasted });
	return null;
}

/** A window's poll, as the apps have them: it asks on an interval while the page is in front, and says whether it is. */
function PollProbe() {
	const front = useInFront();
	useQuery({
		queryKey: ["poll-probe"],
		queryFn: async () => {
			mocks.poll();
			return 1;
		},
		refetchInterval: 40,
		staleTime: 0,
	});
	return <p data-testid="front">{String(front)}</p>;
}

function mount() {
	const root = createRootRoute();
	const gate = createRoute({
		getParentRoute: () => root,
		path: "/gate",
		component: () => (
			<AuthGate>
				{(features, { locked }) => (
					<>
						<p data-testid="inside">{features.join(",")}</p>
						<p data-testid="locked">{String(locked)}</p>
						<PollProbe />
						<PageListeners />
						{/* An open window: its state must survive the signed-out cover. */}
						<input aria-label="window draft" />
					</>
				)}
			</AuthGate>
		),
	});
	const login = createRoute({
		getParentRoute: () => root,
		path: "/login",
		component: () => <p>login page</p>,
	});
	const router = createRouter({
		routeTree: root.addChildren([gate, login]),
		history: createMemoryHistory({ initialEntries: ["/gate"] }),
	});
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	render(
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>,
	);
	return router;
}

beforeEach(() => {
	mocks.me.mockReset();
	mocks.features.mockReset();
	mocks.status.mockReset().mockResolvedValue({ needsSetup: false });
	mocks.login.mockReset();
	mocks.mine.mockReset().mockResolvedValue({ network: "lan", levels: {} });
	mocks.reconnect.mockReset().mockResolvedValue(undefined);
	mocks.poll.mockReset();
	mocks.shortcut.mockReset();
	mocks.pasted.mockReset();
	sessionStorage.removeItem("neo-query-cache:identity");
	setCsrfToken(null);
});

describe("AuthGate", () => {
	it("renders its children with the built features once signed in", async () => {
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockResolvedValue(["home", "desktop"]);
		mount();
		expect((await screen.findByTestId("inside")).textContent).toBe(
			"home,desktop",
		);
	});

	it("shows nothing of the page while the features load", async () => {
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockReturnValue(new Promise(() => {}));
		mount();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(screen.queryByTestId("inside")).toBeNull();
	});

	it("sends a signed-out visitor to /login", async () => {
		mocks.me.mockResolvedValue(null);
		mocks.features.mockRejectedValue(
			new TRPCClientError("no session", {
				result: {
					error: {
						message: "no session",
						code: -32001,
						data: { neoCode: "UNAUTHENTICATED" },
					},
				},
			} as never),
		);
		const router = mount();
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});

	it("a first visit asks the features only once `auth.me` has said there is a session (no 401s to log)", async () => {
		let answer!: (value: unknown) => void;
		mocks.me.mockReturnValue(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		mocks.features.mockResolvedValue(["home"]);
		mount();
		await waitFor(() => expect(mocks.me).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 30));
		expect(mocks.features).not.toHaveBeenCalled();
		expect(mocks.mine).not.toHaveBeenCalled();
		answer({ csrfToken: "csrf" });
		expect((await screen.findByTestId("inside")).textContent).toBe("home");
		expect(mocks.mine).toHaveBeenCalled();
	});

	it("a page that was signed in asks for the session, the features and what this network allows at once, without waiting for any", async () => {
		sessionStorage.setItem("neo-query-cache:identity", "abc");
		// `auth.me` never answers: the other two reads are on their way already.
		mocks.me.mockReturnValue(new Promise(() => {}));
		mocks.features.mockReturnValue(new Promise(() => {}));
		mount();
		await waitFor(() => {
			expect(mocks.me).toHaveBeenCalledTimes(1);
			expect(mocks.features).toHaveBeenCalledTimes(1);
			expect(mocks.mine).toHaveBeenCalledTimes(1);
		});
		// A branded splash holds the place meanwhile.
		expect(screen.getByRole("status").textContent).toContain("Loading");
	});

	it("sends a session that ended while loading the features to /login", async () => {
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockRejectedValue(
			new TRPCClientError("no session", {
				result: {
					error: {
						message: "no session",
						code: -32001,
						data: { neoCode: "UNAUTHENTICATED" },
					},
				},
			} as never),
		);
		const router = mount();
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});

	it("says it could not reach neod when the server fails, and Try again asks again", async () => {
		mocks.me.mockRejectedValueOnce(new Error("down"));
		mount();
		expect(await screen.findByText("Could not reach neod")).toBeTruthy();
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockResolvedValue(["home"]);
		await userEvent.click(screen.getByRole("button", { name: "Try again" }));
		expect((await screen.findByTestId("inside")).textContent).toBe("home");
	});
});

describe("AuthGate: the session ends while the desktop is open", () => {
	async function openDesktop() {
		mocks.me.mockResolvedValue({ csrfToken: "csrf" });
		mocks.features.mockResolvedValue(["home", "desktop"]);
		const router = mount();
		const draft = (await screen.findByLabelText(
			"window draft",
		)) as HTMLInputElement;
		await userEvent.type(draft, "unsaved");
		return { router, draft };
	}

	it("covers the desktop with the lock screen and keeps every window mounted", async () => {
		const { router, draft } = await openDesktop();
		expect(screen.getByTestId("locked").textContent).toBe("false");

		// A call answered 401; `auth.me` now says the session is gone.
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in first"));

		expect(
			await screen.findByRole("dialog", { name: "Signed out" }),
		).toBeTruthy();
		expect(screen.getByTestId("locked").textContent).toBe("true");
		// Same element, same text: nothing was unmounted, and the page did not leave.
		expect(screen.getByLabelText("window draft")).toBe(draft);
		expect(draft.value).toBe("unsaved");
		expect(router.state.location.pathname).toBe("/gate");
		expect(screen.queryByText("Sign in first")).toBeNull();
	});

	it("signs in again over it: the lock goes away, every query is read again, the window is as it was", async () => {
		const { draft } = await openDesktop();
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in first"));
		await screen.findByRole("dialog", { name: "Signed out" });

		mocks.login.mockResolvedValue({ kind: "session", csrfToken: "fresh" });
		mocks.me.mockResolvedValue({ csrfToken: "fresh" });
		const featureCalls = mocks.features.mock.calls.length;
		await userEvent.type(await screen.findByLabelText("Password"), "pw");
		await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
		await waitFor(() =>
			expect(mocks.features.mock.calls.length).toBeGreaterThan(featureCalls),
		);
		expect(screen.getByTestId("locked").textContent).toBe("false");
		expect(screen.getByLabelText("window draft")).toBe(draft);
		expect(draft.value).toBe("unsaved");
	});

	it("says why when the session belongs to another network", async () => {
		await openDesktop();
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in again: you are on Tailscale now."));
		expect(
			await screen.findByText("Sign in again: you are on Tailscale now."),
		).toBeTruthy();
	});

	it("a 401 while the session is in fact fine does not lock", async () => {
		await openDesktop();
		act(() => announceSignedOut("Sign in first"));
		await waitFor(() => expect(mocks.me.mock.calls.length).toBeGreaterThan(1));
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(screen.getByTestId("locked").textContent).toBe("false");
	});

	it("never clears the saved desktop layout", async () => {
		localStorage.setItem("neo-desktop:v1", '{"windows":[1]}');
		await openDesktop();
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in first"));
		await screen.findByRole("dialog", { name: "Signed out" });
		expect(localStorage.getItem("neo-desktop:v1")).toBe('{"windows":[1]}');
		localStorage.removeItem("neo-desktop:v1");
	});

	it("a session forgets an earlier log out, so the end of this one may ask for the passkey", async () => {
		sessionStorage.setItem(LOGGED_OUT_KEY, "1");
		localStorage.setItem(LOGGED_OUT_KEY, "1");
		await openDesktop();
		await waitFor(() =>
			expect(sessionStorage.getItem(LOGGED_OUT_KEY)).toBeNull(),
		);
		expect(localStorage.getItem(LOGGED_OUT_KEY)).toBeNull();
	});

	it("a log out the owner chose goes to /login instead", async () => {
		const { router } = await openDesktop();
		mocks.me.mockResolvedValue(null);
		markLoggedOut();
		act(() => announceSignedOut("Sign in first"));
		await waitFor(() => expect(router.state.location.pathname).toBe("/login"));
	});
});

/** The desktop is up, with a window that holds typed text. */
async function openDesktop() {
	mocks.me.mockResolvedValue({ csrfToken: "csrf" });
	mocks.features.mockResolvedValue(["home", "desktop"]);
	const router = mount();
	const draft = (await screen.findByLabelText(
		"window draft",
	)) as HTMLInputElement;
	await userEvent.type(draft, "unsaved");
	return { router, draft };
}

describe("AuthGate: a sign-in over the signed-out cover", () => {
	it("says the session ended, with the server's reason, and blurs nothing it may not touch: the desktop is inert", async () => {
		const { draft } = await openDesktop();
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in again: you are on Tailscale now."));
		const dialog = await screen.findByRole("dialog", { name: "Signed out" });
		expect(dialog.textContent).toContain(
			"Your session ended. Sign in to continue.",
		);
		expect(dialog.textContent).toContain(
			"Sign in again: you are on Tailscale now.",
		);
		expect(draft.closest("[inert]")).not.toBeNull();
	});

	it("takes clicks and keys with a dialog open below it, which keeps what was typed", async () => {
		await openDesktop();
		render(
			<Dialog open title="Below">
				<input aria-label="below" />
			</Dialog>,
		);
		await userEvent.type(await screen.findByLabelText("below"), "kept");
		const cover = await signOut();
		const password = (await within(cover).findByLabelText(
			"Password",
		)) as HTMLInputElement;
		// (userEvent refuses a click on what has `pointer-events: none`)
		await userEvent.click(password);
		await userEvent.keyboard("pw");
		expect(document.activeElement).toBe(password);
		expect(password.value).toBe("pw");
		expect((screen.getByLabelText("below") as HTMLInputElement).value).toBe(
			"kept",
		);
	});

	it("opens the live connections again with the new cookie first, and only then reads every query again", async () => {
		await openDesktop();
		mocks.me.mockResolvedValue(null);
		act(() => announceSignedOut("Sign in first"));
		await screen.findByRole("dialog", { name: "Signed out" });

		let release!: () => void;
		mocks.reconnect.mockReturnValue(
			new Promise<void>((resolve) => {
				release = resolve;
			}),
		);
		mocks.login.mockResolvedValue({ kind: "session", csrfToken: "fresh" });
		mocks.me.mockResolvedValue({ csrfToken: "fresh" });
		await userEvent.type(await screen.findByLabelText("Password"), "pw");
		await userEvent.click(screen.getByRole("button", { name: "Sign in" }));

		await waitFor(() => expect(mocks.reconnect).toHaveBeenCalledTimes(1));
		const reads = mocks.features.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(mocks.features.mock.calls.length).toBe(reads);

		release();
		await waitFor(() =>
			expect(mocks.features.mock.calls.length).toBeGreaterThan(reads),
		);
	});
});

/** A call answered 401 and `auth.me` says the session is gone: the signed-out sign-in covers the desktop. */
async function signOut() {
	mocks.me.mockResolvedValue(null);
	act(() => announceSignedOut("Sign in first"));
	return screen.findByRole("dialog", { name: "Signed out" });
}

/** What the browser fires when it shows a page again from its back/forward cache. */
function restoreFromCache() {
	const event = new Event("pageshow");
	Object.defineProperty(event, "persisted", { value: true });
	act(() => {
		window.dispatchEvent(event);
	});
}

describe("AuthGate: a page restored from the back/forward cache", () => {
	function held() {
		let answer!: (session: unknown) => void;
		mocks.me.mockReturnValueOnce(
			new Promise((resolve) => {
				answer = resolve;
			}),
		);
		return (session: unknown) => act(() => answer(session));
	}

	it("is covered at once, and shows the signed-out sign-in when the session ended meanwhile (a log out in another tab)", async () => {
		const { draft } = await openDesktop();
		const answer = held();
		restoreFromCache();
		// Nothing of the old desktop shows while the server is asked.
		expect(screen.getByLabelText("Checking the session")).toBeTruthy();
		expect(draft.closest("[inert]")).not.toBeNull();
		await answer(null);
		expect(
			await screen.findByRole("dialog", { name: "Signed out" }),
		).toBeTruthy();
		expect(screen.queryByLabelText("Checking the session")).toBeNull();
	});

	it("uncovers when the session is still there", async () => {
		const { draft } = await openDesktop();
		const answer = held();
		restoreFromCache();
		expect(screen.getByLabelText("Checking the session")).toBeTruthy();
		await answer({ csrfToken: "csrf" });
		await waitFor(() =>
			expect(screen.queryByLabelText("Checking the session")).toBeNull(),
		);
		expect(screen.queryByRole("dialog")).toBeNull();
		expect(draft.closest("[inert]")).toBeNull();
		expect(draft.value).toBe("unsaved");
	});

	it("stays covered while the server cannot be asked, and asks again", async () => {
		await openDesktop();
		const reads = mocks.me.mock.calls.length;
		mocks.me.mockRejectedValueOnce(new Error("offline"));
		restoreFromCache();
		await waitFor(() => expect(mocks.me.mock.calls.length).toBe(reads + 1));
		await new Promise((resolve) => setTimeout(resolve, 50));
		// Not the "Could not reach neo" page (that would drop the windows), and not the desktop either.
		expect(screen.getByLabelText("Checking the session")).toBeTruthy();
		expect(screen.queryByText("Could not reach neod")).toBeNull();
		mocks.me.mockResolvedValue(null);
		expect(
			await screen.findByRole(
				"dialog",
				{ name: "Signed out" },
				{ timeout: 5000 },
			),
		).toBeTruthy();
	});

	it("a page shown the normal way (not from the cache) is not covered", async () => {
		await openDesktop();
		act(() => {
			window.dispatchEvent(new Event("pageshow"));
		});
		expect(screen.queryByLabelText("Checking the session")).toBeNull();
	});
});

/** The owner signs in over the cover, which then goes. */
async function signInAgain(dialog: HTMLElement) {
	mocks.login.mockResolvedValue({ kind: "session", csrfToken: "fresh" });
	mocks.me.mockResolvedValue({ csrfToken: "fresh" });
	await userEvent.type(await within(dialog).findByLabelText("Password"), "pw");
	await userEvent.click(
		within(dialog).getByRole("button", { name: "Sign in" }),
	);
	await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

describe("AuthGate: the signed-out cover keeps the desktop below quiet", () => {
	it("no query polls under it and the fronts of the windows are not in front; after the sign-in they go on", async () => {
		await openDesktop();
		expect(focusManager.isFocused()).toBe(true);
		expect(screen.getByTestId("front").textContent).toBe("true");
		await waitFor(() =>
			expect(mocks.poll.mock.calls.length).toBeGreaterThan(1),
		);

		const dialog = await signOut();
		expect(focusManager.isFocused()).toBe(false);
		expect(screen.getByTestId("front").textContent).toBe("false");
		const reads = mocks.poll.mock.calls.length;
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(mocks.poll.mock.calls.length).toBe(reads);
		// A return to the tab (the browser's focus event) does not refetch under the cover either.
		act(() => {
			window.dispatchEvent(new Event("visibilitychange"));
			window.dispatchEvent(new Event("focus"));
		});
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(mocks.poll.mock.calls.length).toBe(reads);

		await signInAgain(dialog);
		expect(focusManager.isFocused()).toBe(true);
		expect(screen.getByTestId("front").textContent).toBe("true");
		await waitFor(() =>
			expect(mocks.poll.mock.calls.length).toBeGreaterThan(reads),
		);
	});

	it("takes the focus out of the desktop and into the cover", async () => {
		const { draft } = await openDesktop();
		draft.focus();
		expect(document.activeElement).toBe(draft);
		const dialog = await signOut();
		expect(document.activeElement).not.toBe(draft);
		expect(dialog.contains(document.activeElement)).toBe(true);
		expect(draft.closest("[inert]")).not.toBeNull();
	});

	it("a paste or a drop outside the cover never reaches the desktop; the cover's own field takes a paste", async () => {
		const { draft } = await openDesktop();
		const seen: string[] = [];
		const types = ["paste", "drop", "cut", "copy", "beforeinput", "keyup"];
		const onEvent = (event: Event) => seen.push(event.type);
		// What the Drop window does: a `paste` listener on the document (and a drop zone that takes `drop`).
		for (const type of types) document.addEventListener(type, onEvent);
		try {
			fireEvent.paste(draft);
			expect(seen).toEqual(["paste"]);

			const dialog = await signOut();
			seen.length = 0;
			expect(fireEvent.paste(document.body)).toBe(false);
			expect(fireEvent.drop(document.body)).toBe(false);
			fireEvent.paste(draft);
			fireEvent.drop(draft);
			fireEvent.cut(draft);
			fireEvent.copy(document.body);
			fireEvent(document.body, new Event("beforeinput", { bubbles: true }));
			fireEvent.keyUp(draft, { key: "a" });
			expect(seen).toEqual([]);

			// The cover's password field still takes a paste.
			fireEvent.paste(await within(dialog).findByLabelText("Password"));
			expect(seen).toEqual(["paste"]);

			await signInAgain(dialog);
			seen.length = 0;
			fireEvent.paste(draft);
			fireEvent.drop(draft);
			expect(seen).toEqual(["paste", "drop"]);
		} finally {
			for (const type of types) document.removeEventListener(type, onEvent);
		}
	});

	it("no key outside the cover reaches the desktop; the cover's own fields keep theirs", async () => {
		const { draft } = await openDesktop();
		const seen: string[] = [];
		const onKey = (event: KeyboardEvent) => seen.push(event.key);
		// What the desktop's shortcuts do: one capture listener on the document.
		document.addEventListener("keydown", onKey, true);
		try {
			fireEvent.keyDown(draft, { key: "a" });
			expect(seen).toEqual(["a"]);

			const dialog = await signOut();
			seen.length = 0;
			fireEvent.keyDown(document.body, { key: "k", metaKey: true });
			fireEvent.keyDown(document.body, {
				key: "w",
				altKey: true,
				shiftKey: true,
			});
			fireEvent.keyDown(draft, { key: "x" });
			expect(seen).toEqual([]);

			// The password field of the cover is typed in as usual.
			fireEvent.keyDown(await within(dialog).findByLabelText("Password"), {
				key: "p",
			});
			expect(seen).toEqual(["p"]);

			await signInAgain(dialog);
			seen.length = 0;
			fireEvent.keyDown(draft, { key: "b" });
			expect(seen).toEqual(["b"]);
		} finally {
			document.removeEventListener("keydown", onKey, true);
		}
	});

	const CLOSE = { key: "W", code: "KeyW", altKey: true, shiftKey: true };
	const LAUNCHER = { key: "k", code: "KeyK", metaKey: true };

	it("keys typed in the cover's field, or on the cover itself, never work the desktop's shortcuts (close, launcher)", async () => {
		await openDesktop();
		fireEvent.keyDown(document.body, LAUNCHER);
		expect(mocks.shortcut).toHaveBeenCalledWith({ type: "launcher" });
		mocks.shortcut.mockClear();

		const dialog = await signOut();
		const password = await within(dialog).findByLabelText("Password");
		// The password field has the focus; the cover itself holds it where no field autofocuses (a passkey is the default).
		for (const target of [password, dialog]) {
			fireEvent.keyDown(target, CLOSE);
			fireEvent.keyDown(target, LAUNCHER);
		}
		expect(mocks.shortcut).not.toHaveBeenCalled();
		// The keys still reach the cover's own field.
		await userEvent.type(password, "pw");
		expect((password as HTMLInputElement).value).toBe("pw");
		await userEvent.clear(password);

		await signInAgain(dialog);
		mocks.shortcut.mockClear();
		fireEvent.keyDown(document.body, CLOSE);
		expect(mocks.shortcut).toHaveBeenCalledWith({ type: "close" });
	});

	it("a paste, a drag or a drop aimed at the cover itself is stopped and cancelled: a Drop window uploads nothing", async () => {
		await openDesktop();
		const clipboard = (text: string) => ({
			clipboardData: { getData: () => text, files: [] },
		});
		fireEvent.paste(document.body, clipboard("before"));
		expect(mocks.pasted).toHaveBeenCalledWith("before");
		mocks.pasted.mockClear();

		const seen: string[] = [];
		const types = ["paste", "dragover", "drop"];
		const onEvent = (event: Event) => seen.push(event.type);
		for (const type of types) document.addEventListener(type, onEvent);
		try {
			const dialog = await signOut();
			const password = await within(dialog).findByLabelText("Password");
			// A click on the cover's empty area focuses it; Cmd/Ctrl+V then pastes at it.
			expect(fireEvent.paste(dialog, clipboard("secret"))).toBe(false);
			expect(fireEvent.paste(dialog.querySelector("h1") ?? dialog)).toBe(false);
			// Nothing can be dropped while covered, on the cover or in its field: the browser would open a dropped file.
			expect(fireEvent.dragOver(dialog)).toBe(false);
			expect(fireEvent.drop(dialog)).toBe(false);
			expect(fireEvent.dragOver(password)).toBe(false);
			expect(fireEvent.drop(password)).toBe(false);
			expect(seen).toEqual([]);
			expect(mocks.pasted).not.toHaveBeenCalled();

			// A paste into the password field is the field's (and Drop leaves editable targets alone).
			expect(fireEvent.paste(password, clipboard("pw"))).toBe(true);
			expect(seen).toEqual(["paste"]);
			expect(mocks.pasted).not.toHaveBeenCalled();
		} finally {
			for (const type of types) document.removeEventListener(type, onEvent);
		}
	});
});

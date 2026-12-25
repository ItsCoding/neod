import {
	openings,
	type SignInAddress,
	type SignInSet,
	type VisitorCheck,
} from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { guest } from "@/features/settings/guests/fixtures";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { address, list, policy, ROUTE, visitorCheck } from "./fixtures";
import { SignInDialog } from "./SignInDialog";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	get: vi.fn(),
	list: vi.fn(),
	set: vi.fn(),
	check: vi.fn(),
	applyNow: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
	status: vi.fn(),
	guests: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		guests: { list: { query: mocks.guests } },
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: mocks.status },
		},
		network: {
			gateway: {
				applyNow: { mutate: mocks.applyNow },
				route: {
					get: { query: mocks.get },
					list: { query: mocks.list },
					set: { mutate: mocks.set },
					check: { mutate: mocks.check },
				},
			},
		},
	},
}));

/** What the server stores for the address. */
let stored: SignInAddress;

/** The server's refusal of a change that opens something, as `network.gateway.route.set` words it. */
const refusal = (what: string) =>
	trpcError(
		`This opens spotify to more: ${what}. Send widen: true (your password is asked), or leave it as it is.`,
		"INVALID",
	);

/** A server that refuses what opens until it is sent with `widen`, and asks for the password before it takes that. */
function serverTakes(body: SignInSet) {
	const opened = openings(
		{ auth: stored.auth, policy: stored.policy },
		{ auth: body.auth, policy: body.policy ?? null },
	);
	if (opened.length > 0 && !body.widen)
		return Promise.reject(refusal(opened.join("; ")));
	if (body.widen && mocks.confirm.mock.calls.length === 0)
		return Promise.reject(confirmRequiredError());
	stored = {
		...stored,
		auth: body.auth,
		policy: body.auth === "login" ? (body.policy ?? stored.policy) : null,
		runs: body.auth,
		live: true,
	};
	return Promise.resolve(stored);
}

beforeEach(() => {
	stored = address();
	mocks.features.mockReset().mockResolvedValue(["app-login", "gateway"]);
	mocks.get.mockReset().mockImplementation(async () => stored);
	mocks.list.mockReset().mockImplementation(async () => list(stored));
	mocks.set.mockReset().mockImplementation(serverTakes);
	mocks.check.mockReset();
	mocks.applyNow
		.mockReset()
		.mockResolvedValue({ ok: true, changed: true, message: null });
	mocks.confirm.mockReset().mockResolvedValue({ csrfToken: "c" });
	mocks.totp.mockReset().mockResolvedValue({ enabled: false });
	mocks.status.mockReset().mockResolvedValue({ network: "lan" });
	mocks.guests.mockReset().mockResolvedValue([]);
});

/** The dialog as a page holds it: closing it unmounts it. */
function Held({ onOpenChange }: { onOpenChange: (open: boolean) => void }) {
	const [isOpen, setOpen] = useState(true);
	return (
		<SignInDialog
			routeId={ROUTE}
			open={isOpen}
			onOpenChange={(next) => {
				onOpenChange(next);
				setOpen(next);
			}}
		/>
	);
}

function open() {
	const onOpenChange = vi.fn();
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const view = render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<Held onOpenChange={onOpenChange} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
	return { ...view, client, onOpenChange, user: userEvent.setup() };
}

afterEach(() => {
	for (const fold of document.querySelectorAll("body > details")) fold.remove();
});

const dialog = () => screen.findByRole("dialog", { name: "Edit spotify" });
const choice = (title: string) =>
	screen.findByRole("radio", { name: new RegExp(title) });
const toggle = (name: string) =>
	screen.getByRole("switch", { name }) as HTMLInputElement;
const save = () =>
	screen.getByRole("button", { name: "Save changes" }) as HTMLButtonElement;
const confirmDialog = () =>
	screen.findByRole("dialog", { name: "Confirm it's you" });

async function confirmWithPassword(user: ReturnType<typeof userEvent.setup>) {
	await user.type(await screen.findByLabelText("Password"), "pw");
	await user.click(screen.getByRole("button", { name: "Confirm" }));
}

describe("SignInDialog", () => {
	it("shows the three choices with the approved words", async () => {
		open();
		const box = await dialog();
		expect(
			within(box).getByText("spotify.lab.example.com · Private network"),
		).toBeTruthy();
		const group = within(box).getByRole("radiogroup", { name: "Sign-in" });
		expect(
			within(group)
				.getAllByRole("radio")
				.map((r) => r.closest("label")?.querySelector("b")?.textContent),
		).toEqual([
			"No sign-in at neod",
			"Sign in with neod",
			"Only in the neod desktop",
		]);
		expect(
			((await choice("Sign in with neod")) as HTMLInputElement).checked,
		).toBe(true);
		expect(within(box).getByText("Who gets in")).toBeTruthy();
		expect(
			within(box).getByText("The owner of this server, always."),
		).toBeTruthy();
	});

	it("shows what opening does, and asks for the password with the server's sentence", async () => {
		const { user, onOpenChange } = open();
		await user.click(await choice("No sign-in at neod"));
		expect(screen.getByText("This opens things up")).toBeTruthy();
		expect(screen.getByText("Saving asks for your password.")).toBeTruthy();
		await user.click(save());
		const confirm = await confirmDialog();
		expect(
			within(confirm)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual([
			"This opens spotify to more: anyone who reaches the address gets in without a sign-in.",
		]);
		expect(mocks.set.mock.calls[0]?.[0]).not.toHaveProperty("widen");
		await confirmWithPassword(user);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).toHaveBeenCalledTimes(2);
		expect(mocks.set).toHaveBeenLastCalledWith({
			id: ROUTE,
			auth: "none",
			widen: true,
		});
		expect(await screen.findByText("Works at the next request.")).toBeTruthy();
	});

	it("cancelling the password keeps the dialog and saves nothing", async () => {
		const { user, onOpenChange } = open();
		await user.click(await choice("No sign-in at neod"));
		await user.click(save());
		const confirm = await confirmDialog();
		await user.click(within(confirm).getByRole("button", { name: "Cancel" }));
		await waitFor(() => expect(confirm.isConnected).toBe(false));
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(stored.auth).toBe("login");
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(screen.queryByText("Not saved")).toBeNull();
		expect(
			((await choice("No sign-in at neod")) as HTMLInputElement).checked,
		).toBe(true);
	});

	it("shows a refusal in the server's words and does not send it again", async () => {
		mocks.set
			.mockReset()
			.mockRejectedValue(
				trpcError(
					"neod cannot offer a sign-in: it has no certificate yet. Set up the names under Settings, Names & DNS.",
					"BAD_REQUEST",
				),
			);
		stored = address({ auth: "none", policy: null, runs: "none" });
		const { user, onOpenChange } = open();
		await user.click(await choice("Sign in with neod"));
		await user.click(save());
		expect(await screen.findByText(/it has no certificate yet/)).toBeTruthy();
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(mocks.set.mock.calls[0]?.[0]).not.toHaveProperty("widen");
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("shows an address changed somewhere else again and saves nothing", async () => {
		const { user, onOpenChange } = open();
		await user.click(
			await screen.findByRole("switch", { name: "Only after a passkey" }),
		);
		stored = address({ auth: "neo", policy: null, runs: "neo" });
		await user.click(save());
		expect(
			await screen.findByText(
				"This address was changed somewhere else. Look again before you save.",
			),
		).toBeTruthy();
		expect(mocks.set).not.toHaveBeenCalled();
		expect(onOpenChange).not.toHaveBeenCalled();
		expect(
			((await choice("Only in the neod desktop")) as HTMLInputElement).checked,
		).toBe(true);
	});

	it("looks again after the password, and sends nothing if the address changed meanwhile", async () => {
		const { user } = open();
		await user.click(await choice("No sign-in at neod"));
		await user.click(save());
		await confirmDialog();
		stored = address({ policy: policy({ require: "passkey" }) });
		await confirmWithPassword(user);
		expect(await screen.findByText(/changed somewhere else/)).toBeTruthy();
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(stored.auth).toBe("login");
	});

	it("narrowing saves without the password and without widen", async () => {
		const { user, onOpenChange } = open();
		await user.click(
			await screen.findByRole("switch", { name: "Only after a passkey" }),
		);
		await user.click(save());
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(mocks.set).toHaveBeenCalledWith({
			id: ROUTE,
			auth: "login",
			policy: policy({ require: "passkey" }),
		});
	});

	it("a save that changes nothing sends nothing", async () => {
		const { user, onOpenChange } = open();
		await dialog();
		await waitFor(() => expect(save().disabled).toBe(false));
		await user.click(save());
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("a direct port blocks telling and offers to show it", async () => {
		stored = address({ ports: { seen: true, direct: [2342] } });
		const port = document.createElement("details");
		port.innerHTML =
			'<summary>Direct port access (advanced)</summary><label><input type="checkbox" role="switch"><span class="sr-only">Direct port access</span></label>';
		document.body.append(port);
		const { user, onOpenChange } = open();
		await dialog();
		expect(
			await screen.findByText("neod can’t tell this app yet"),
		).toBeTruthy();
		expect(screen.getByText(/also has a direct port \(2342\)/)).toBeTruthy();
		expect(toggle("Tell the app who signed in").disabled).toBe(true);
		await user.click(
			screen.getByRole("button", { name: "Show the direct port" }),
		);
		expect(onOpenChange).toHaveBeenCalledWith(false);
		await waitFor(() => expect(port.open).toBe(true));
		await waitFor(() =>
			expect(document.activeElement).toBe(port.querySelector("input")),
		);
	});

	it("says where the direct port is when this page has no switch for it", async () => {
		stored = address({ ports: { seen: true, direct: [2342] } });
		const { user, onOpenChange } = open();
		await user.click(
			await screen.findByRole("button", { name: "Show the direct port" }),
		);
		expect(
			screen.getByText(/under Publishing of the stack, Direct port access/),
		).toBeTruthy();
		expect(onOpenChange).not.toHaveBeenCalled();
	});

	it("telling can be switched off while a direct port holds it back", async () => {
		stored = address({
			ports: { seen: true, direct: [2342] },
			identity: "held-direct-port",
			policy: policy({ tellApp: true }),
		});
		const { user } = open();
		await dialog();
		await screen.findByText(/Until then neod refuses spotify/);
		const tell = toggle("Tell the app who signed in");
		expect(tell.checked).toBe(true);
		expect(tell.disabled).toBe(false);
		await user.click(tell);
		await user.click(save());
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		expect(mocks.set.mock.calls[0]?.[0].policy.tellApp).toBe(false);
	});

	it("a machine needs the tick before telling can be saved", async () => {
		stored = address({
			label: "spotify",
			owner: { kind: "machine", uuid: "0".repeat(32) },
			ports: { seen: false, direct: [] },
		});
		const { user } = open();
		await dialog();
		await user.click(
			await screen.findByRole("switch", { name: "Tell the app who signed in" }),
		);
		expect(screen.getByText(/It runs in a virtual machine/)).toBeTruthy();
		expect(screen.getByText("Tick the box to save")).toBeTruthy();
		expect(save().disabled).toBe(true);
		await user.click(
			screen.getByRole("checkbox", {
				name: "I have checked that spotify is reachable only through this address",
			}),
		);
		expect(save().disabled).toBe(false);
		await user.click(save());
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(1));
		expect(mocks.set.mock.calls[0]?.[0]).toMatchObject({
			confirmUnknown: true,
		});
	});

	it("refuses telling another neod and says why", async () => {
		stored = address({ otherNeod: true });
		open();
		await dialog();
		expect(
			await screen.findByText(
				"spotify is marked as another neod, which is told no name.",
				{ exact: false },
			),
		).toBeTruthy();
		expect(toggle("Tell the app who signed in").disabled).toBe(true);
	});

	it("lets telling be switched off for an address marked afterwards", async () => {
		stored = address({
			otherNeod: true,
			policy: policy({ tellApp: true }),
		});
		const { user } = open();
		await dialog();
		const tell = toggle("Tell the app who signed in");
		expect(tell.disabled).toBe(false);
		// nothing is told, so no example of what would be
		expect(screen.queryByText("What the app gets, for example:")).toBeNull();
		await user.click(tell);
		expect(tell.disabled).toBe(true);
	});

	it("shows the pass details only when both are known", async () => {
		stored = address({ clientId: null });
		const { user } = open();
		await user.click(
			await screen.findByRole("switch", { name: "Tell the app who signed in" }),
		);
		expect(screen.getByText("What the app gets, for example:")).toBeTruthy();
		expect(screen.queryByText("For people building an app")).toBeNull();
	});

	it("home network and telling disable each other", async () => {
		const { user } = open();
		await dialog();
		const home = () => toggle("No sign-in from your home network");
		const tell = () => toggle("Tell the app who signed in");
		await user.click(
			await screen.findByRole("switch", { name: "Tell the app who signed in" }),
		);
		expect(home().disabled).toBe(true);
		await user.click(tell());
		await user.click(home());
		expect(tell().disabled).toBe(true);
		expect(
			screen.getByText("At home, the guests you chose don’t matter"),
		).toBeTruthy();
	});

	it("offers the phone presets with their paths and says they skip the sign-in", async () => {
		const { user } = open();
		await dialog();
		await user.click(await screen.findByText("Apps on phones"));
		await user.selectOptions(
			screen.getByLabelText("Let apps through"),
			"nextcloud",
		);
		expect(screen.getByText("/index.php/login/v2/*")).toBeTruthy();
		expect(screen.getByText("These paths skip neod’s sign-in")).toBeTruthy();
		await user.selectOptions(
			screen.getByLabelText("Let apps through"),
			"custom",
		);
		await user.type(screen.getByLabelText("Paths"), "/*");
		expect(screen.getByText("That would open the whole app")).toBeTruthy();
		await user.click(save());
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("says the second sentence without sign-in only when the gateway runs none", async () => {
		stored = address({ live: false, runs: "none" });
		const first = open();
		expect(await screen.findByText("Saved but not live yet")).toBeTruthy();
		expect(screen.getByText("without neod’s sign-in")).toBeTruthy();
		first.unmount();

		stored = address({ live: false, runs: "neo" });
		open();
		expect(await screen.findByText("Saved but not live yet")).toBeTruthy();
		expect(screen.queryByText("without neod’s sign-in")).toBeNull();
	});

	it("does not say an address the gateway has not loaded opens as before", async () => {
		stored = address({ live: false, runs: null });
		open();
		expect(await screen.findByText("Saved but not live yet")).toBeTruthy();
		const banner = screen.getByText(/The gateway did not take the change/);
		expect(banner.textContent).toBe(
			"The gateway did not take the change. neod has not loaded spotify.lab.example.com into it, so it can’t say how the address opens right now.",
		);
	});

	it("says no guests only once the list is read: not while it loads, not when it fails", async () => {
		mocks.guests.mockReturnValue(new Promise(() => {}));
		const first = open();
		expect(await screen.findByText("Loading the guests…")).toBeTruthy();
		expect(screen.queryByText(/No guests yet/)).toBeNull();
		first.unmount();

		mocks.guests.mockRejectedValue(trpcError("No answer", "X"));
		open();
		expect(
			await screen.findByText("The guest list could not be read."),
		).toBeTruthy();
		expect(screen.queryByText(/No guests yet/)).toBeNull();
	});

	it("applies the stored settings again without sending the draft", async () => {
		stored = address({ live: false, runs: "none" });
		const { user } = open();
		await user.click(await choice("Only in the neod desktop"));
		await user.click(screen.getByRole("button", { name: "Apply again" }));
		await waitFor(() => expect(mocks.applyNow).toHaveBeenCalledTimes(1));
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("goes on from what is stored when a save could not go live", async () => {
		mocks.set.mockReset().mockImplementation(async (body: SignInSet) => {
			stored = {
				...stored,
				auth: body.auth,
				policy: body.policy ?? null,
				live: false,
			};
			throw trpcError(
				"Saved, but the gateway could not apply it yet",
				"UNAVAILABLE",
			);
		});
		stored = address({ auth: "none", policy: null, runs: "none" });
		const { user } = open();
		await user.click(await choice("Sign in with neod"));
		await user.click(save());
		expect(await screen.findByText("Saved but not live yet")).toBeTruthy();
		expect(screen.getByText(/could not apply it yet/)).toBeTruthy();
		// what was stored is not "changed somewhere else"
		mocks.set.mockImplementation(serverTakes);
		await user.click(save());
		await waitFor(() => expect(mocks.set).toHaveBeenCalledTimes(2));
		expect(screen.queryByText(/changed somewhere else/)).toBeNull();
	});

	it("shows one row per probe and the direct port, and says it checks what is saved", async () => {
		stored = address({ ports: { seen: true, direct: [2342] } });
		const probes: VisitorCheck["probes"] = [
			{ from: "lan", path: "/", status: 302, outcome: "sign-in" },
			{ from: "tailscale", path: "/", status: 302, outcome: "sign-in" },
		];
		mocks.check.mockResolvedValue(visitorCheck(probes));
		const { user } = open();
		await user.click(
			await screen.findByRole("switch", { name: "Only after a passkey" }),
		);
		expect(
			screen.getByText(
				"It checks what is saved now, not the changes you have not saved.",
			),
		).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Check" }));
		expect(await screen.findByText("Not protected")).toBeTruthy();
		expect(screen.getAllByText("neod’s sign-in page")).toHaveLength(2);
		expect(screen.getByText("Direct port 2342")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Check again" })).toBeTruthy();
		expect(mocks.check).toHaveBeenCalledWith({ id: ROUTE });
		expect(mocks.set).not.toHaveBeenCalled();
	});

	it("says why the settings could not be read", async () => {
		mocks.get
			.mockReset()
			.mockRejectedValue(trpcError("No such address", "NOT_FOUND"));
		open();
		expect(await screen.findByText("No such address")).toBeTruthy();
		expect(save().disabled).toBe(true);
	});

	const ROBIN = "a".repeat(32);
	const KIM = "b".repeat(32);

	/** An address with guests, on a server that takes them with the sign-in. */
	function withGuests(ids: string[]) {
		stored = address({ guests: ids });
		mocks.guests.mockResolvedValue([
			guest({ id: ROBIN }),
			guest({
				id: KIM,
				displayName: "Kim Example",
				email: "kim@example.com",
				shortName: "kim",
				state: "invited",
			}),
		]);
		mocks.set.mockImplementation(async (body) => {
			const added = (body.guests ?? []).filter(
				(id: string) => !stored.guests.includes(id),
			);
			const opened = [
				...(stored.auth === "neo" &&
				body.auth === "login" &&
				stored.guests.length > 0
					? ["the guests you gave this address get in"]
					: []),
				...(added.length > 0 ? ["1 more guest gets in"] : []),
				...(stored.publicName
					? [
							`the public address ${stored.publicName} lets anyone in without this sign-in`,
						]
					: []),
			];
			const opens = added.length > 0 || opened[0]?.startsWith("the guests");
			if (opens && !body.widen) throw refusal(opened.join("; "));
			if (body.widen && mocks.confirm.mock.calls.length === 0)
				throw confirmRequiredError();
			stored = { ...stored, guests: body.guests ?? stored.guests };
			return stored;
		});
	}

	it("adding a guest asks for the password and sends the whole set", async () => {
		withGuests([ROBIN]);
		const { user, onOpenChange } = open();
		const kim = (await screen.findByRole("checkbox", {
			name: /Kim Example/,
		})) as HTMLInputElement;
		expect(kim.checked).toBe(false);
		expect(
			screen.getByText("kim@example.com · invited, not set up yet"),
		).toBeTruthy();
		await user.click(kim);
		await user.click(save());
		const confirm = await confirmDialog();
		expect(
			within(confirm)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual([
			"This opens spotify to more: 1 more guest gets in.",
			"Kim Example can open spotify.",
		]);
		await confirmWithPassword(user);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).toHaveBeenLastCalledWith({
			id: ROUTE,
			auth: "login",
			policy: policy(),
			guests: [ROBIN, KIM],
			widen: true,
		});
	});

	it("taking one away sends no widen", async () => {
		withGuests([ROBIN, KIM]);
		const { user, onOpenChange } = open();
		await user.click(
			await screen.findByRole("checkbox", { name: /Kim Example/ }),
		);
		await user.click(save());
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).toHaveBeenCalledTimes(1);
		expect(mocks.set).toHaveBeenCalledWith({
			id: ROUTE,
			auth: "login",
			policy: policy(),
			guests: [ROBIN],
		});
	});

	it("says that guests come back with the sign-in, and sends widen", async () => {
		withGuests([ROBIN]);
		stored = { ...stored, auth: "neo", policy: null, runs: "neo" };
		const { user, onOpenChange } = open();
		await user.click(await choice("Sign in with neod"));
		const line = "The guests of this app can then open it here too.";
		expect(screen.getByText(line)).toBeTruthy();
		await user.click(save());
		const confirm = await confirmDialog();
		expect(
			within(confirm).getByText(
				"This opens spotify to more: the guests you gave this address get in.",
			),
		).toBeTruthy();
		await confirmWithPassword(user);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set).toHaveBeenLastCalledWith({
			id: ROUTE,
			auth: "login",
			policy: policy(),
			widen: true,
		});
	});

	it("names a public name that stays open to anyone, on the screen and in the password step", async () => {
		withGuests([]);
		stored = { ...stored, publicName: "films.example.test" };
		const { user } = open();
		expect(await screen.findByText("Still open to anyone")).toBeTruthy();
		expect(
			screen.getByText(
				"films.example.test is a public address of spotify without this sign-in: anyone on the Internet gets in there. Change or remove it under Publishing.",
			),
		).toBeTruthy();
		await user.click(
			await screen.findByRole("checkbox", { name: /Kim Example/ }),
		);
		await user.click(save());
		const confirm = await confirmDialog();
		expect(
			within(confirm).getByText(
				/the public address films\.example\.test lets anyone in without this sign-in/,
			),
		).toBeTruthy();
		expect(document.body.textContent).not.toContain("Send widen");
	});

	it("says no more of a public name on another port than that it reaches the same place", async () => {
		withGuests([]);
		stored = {
			...stored,
			publicName: "films.example.test",
			publicNameBeside: true,
		};
		open();
		expect(await screen.findByText("A public address beside it")).toBeTruthy();
		expect(
			screen.getByText(
				`films.example.test is a public address that anyone on the Internet can open. It reaches the same ${stored.owner.kind === "machine" ? "machine" : "service"} as spotify without this sign-in. Change or remove it under Publishing.`,
			),
		).toBeTruthy();
		expect(screen.queryByText("Still open to anyone")).toBeNull();
	});

	it("does not say a save works at once at a public address Cloudflare keeps", async () => {
		stored = { ...stored, behindAccess: true };
		const { user } = open();
		await user.click(
			await screen.findByRole("switch", { name: "Only after a passkey" }),
		);
		await user.click(save());
		expect(
			await screen.findByText(
				"At home and over Tailscale, at the next request. At a public address Cloudflare decides.",
			),
		).toBeTruthy();
		expect(screen.queryByText("Works at the next request.")).toBeNull();
	});

	it("keeps the ticked guests after a change that was stored but did not go live, and gives them with the next save", async () => {
		withGuests([]);
		stored = { ...stored, auth: "neo", policy: null, runs: "neo" };
		mocks.set.mockImplementationOnce(async (body) => {
			// the server stores the address and its rules, fails to load them, and gives nobody
			stored = {
				...stored,
				auth: body.auth,
				policy: body.policy ?? null,
				live: false,
			};
			throw trpcError("Saved, but the gateway could not apply it yet", "X");
		});
		const { user, onOpenChange } = open();
		await user.click(await choice("Sign in with neod"));
		const kim = async () =>
			(await screen.findByRole("checkbox", {
				name: /Kim Example/,
			})) as HTMLInputElement;
		await user.click(await kim());
		await user.click(save());
		expect(
			await screen.findByText(
				"Saved, but the gateway could not apply it yet. The ticked guests are not given yet: save again to give them.",
			),
		).toBeTruthy();
		expect(screen.getByText("Not all saved")).toBeTruthy();
		expect((await kim()).checked).toBe(true);
		await user.click(save());
		await confirmWithPassword(user);
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
		expect(mocks.set.mock.calls.at(-1)?.[0]).toMatchObject({
			guests: [KIM],
			widen: true,
		});
		expect(screen.queryByText(/changed somewhere else/)).toBeNull();
	});

	it("says where guests are added while there are none", async () => {
		withGuests([]);
		mocks.guests.mockResolvedValue([]);
		open();
		expect(
			await screen.findByText(/No guests yet\. Add them under/),
		).toBeTruthy();
		expect(
			screen.getByRole("button", { name: "Settings, Guests" }),
		).toBeTruthy();
	});

	it("passes axe", async () => {
		open();
		const box = await dialog();
		await within(box).findByText("Who gets in");
		expect((await axe(box)).violations).toEqual([]);
	});
});

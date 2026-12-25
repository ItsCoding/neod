import type { PublicHostname } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { publicHostname } from "@/features/docker/test-fixtures";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { PublicSignInCard } from "./PublicSignIn";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	guests: vi.fn(),
	signInList: vi.fn(),
	stackUpdate: vi.fn(),
	stackTest: vi.fn(),
	machineUpdate: vi.fn(),
	machineTest: vi.fn(),
	confirm: vi.fn(),
	totp: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		totp: { status: { query: mocks.totp } },
		auth: {
			confirm: { mutate: mocks.confirm },
			status: { query: async () => ({}) },
		},
		guests: { list: { query: mocks.guests } },
		network: { gateway: { route: { list: { query: mocks.signInList } } } },
		stacks: {
			publishing: {
				hostnames: {
					update: { mutate: mocks.stackUpdate },
					test: { mutate: mocks.stackTest },
				},
			},
		},
		machines: {
			hostnames: {
				update: { mutate: mocks.machineUpdate },
				test: { mutate: mocks.machineTest },
			},
		},
	},
}));

const KEYS = "https://login.lab.example.org/.well-known/jwks.json";
const CLIENT = "0123456789abcdef0123456789abcdef";
const behind = (over: Partial<PublicHostname> = {}) =>
	publicHostname({ id: "h-web", hostname: "web.example.org", ...over });
const told = (over: Partial<PublicHostname> = {}) =>
	behind({ tellApp: true, clientId: CLIENT, ...over });

function renderCard(
	hostnames: PublicHostname[],
	kind: "stack" | "machine" = "stack",
) {
	const refresh = vi.fn();
	const view = render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ConfirmProvider>
				<main>
					<PublicSignInCard
						kind={kind}
						hostnames={hostnames}
						refresh={refresh}
					/>
				</main>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return { ...view, refresh };
}

/** Opens the dialog of `web.example.org`. */
async function open(user: ReturnType<typeof userEvent.setup>) {
	await user.click(
		await screen.findByRole("button", {
			name: "Who gets in at web.example.org",
		}),
	);
	return screen.findByRole("dialog", { name: "Who gets in" });
}

const tell = (dialog: HTMLElement) =>
	within(dialog).getByRole("switch", {
		name: "Tell the app who signed in",
	}) as HTMLInputElement;

beforeEach(() => {
	for (const mock of Object.values(mocks)) mock.mockReset();
	mocks.features.mockResolvedValue(["app-login", "gateway"]);
	mocks.guests.mockResolvedValue([]);
	mocks.signInList.mockResolvedValue({ keysUrl: KEYS, addresses: [] });
	mocks.totp.mockResolvedValue({ enabled: false });
	mocks.confirm.mockResolvedValue({ csrfToken: "c" });
	mocks.stackUpdate.mockResolvedValue({});
	mocks.machineUpdate.mockResolvedValue([]);
});

describe("PublicSignInCard", () => {
	it("is not shown while sign-in to apps is off", async () => {
		mocks.features.mockResolvedValue(["gateway"]);
		renderCard([behind()]);
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(screen.queryByText("web.example.org")).toBeNull();
	});

	it("is not shown without a name behind Cloudflare Access", async () => {
		renderCard([behind({ access: { mode: "public" } })]);
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(screen.queryByText("Who gets in at public addresses")).toBeNull();
	});

	it("lists the names behind Access with what neod does there", async () => {
		renderCard([
			told(),
			behind({
				id: "h-2",
				hostname: "open.example.org",
				access: { mode: "public" },
			}),
			told({ id: "h-3", hostname: "held.example.org", held: "direct-port" }),
		]);
		await screen.findByText("web.example.org");
		expect(screen.queryByText("open.example.org")).toBeNull();
		expect(screen.getAllByText("Behind Cloudflare Access")).toHaveLength(2);
		expect(screen.getAllByText("App learns who")).toHaveLength(2);
		expect(screen.getAllByText("Not opened")).toHaveLength(1);
	});

	it("says who gets in, and names the people it blocks", async () => {
		mocks.guests.mockResolvedValue([
			{ id: "g1", state: "active", email: "sam@example.com" },
			{ id: "g2", state: "off", email: "robin@example.com" },
			{ id: "g3", state: "removed", email: "robin@example.com" },
		]);
		const user = userEvent.setup();
		renderCard([behind()]);
		const dialog = await open(user);
		within(dialog).getByText(
			"Who gets in here is decided in your Cloudflare Access policy, not in neod. neod checks Cloudflare’s pass on every request.",
		);
		within(dialog).getByText("You or a guest, known by e-mail");
		// at a public address everybody is in that group, you and a guest too
		within(dialog).getByText(
			"The app can be told who it is (in the group “external” too).",
		);
		within(dialog).getByText(
			"Let in. An app that is told who signed in sees them marked as “external”.",
		);
		expect(
			await within(dialog).findByText(
				"Blocked by e-mail. Now: robin@example.com, robin@example.com.",
			),
		).toBeTruthy();
		const link = within(dialog).getByRole("link", { name: "Open Cloudflare" });
		expect(link.getAttribute("href")).toBe("https://one.dash.cloudflare.com/");
		expect(link.getAttribute("rel")).toContain("noopener");
	});

	it("switches Tell the app on, without a password", async () => {
		const user = userEvent.setup();
		const { refresh } = renderCard([behind()]);
		const dialog = await open(user);
		await user.click(tell(dialog));
		await waitFor(() =>
			expect(mocks.stackUpdate).toHaveBeenCalledWith({
				id: "h-web",
				tellApp: true,
			}),
		);
		await waitFor(() => expect(refresh).toHaveBeenCalled());
		expect(
			screen.queryByRole("dialog", { name: "Confirm it's you" }),
		).toBeNull();
	});

	it("switching it off asks for the password and says what it ends", async () => {
		mocks.stackUpdate.mockImplementation(async () => {
			if (!mocks.confirm.mock.calls.length) throw confirmRequiredError();
			return {};
		});
		const user = userEvent.setup();
		renderCard([told()]);
		const dialog = await open(user);
		await user.click(tell(dialog));
		const question = await screen.findByRole("dialog", {
			name: "Confirm it's you",
		});
		within(question).getByText(
			"The app at web.example.org is no longer told who signed in.",
		);
		within(question).getByText(
			"An app that was told may then take a visitor without a name for its owner.",
		);
		await user.type(within(question).getByLabelText("Password"), "pw");
		await user.click(within(question).getByRole("button", { name: "Confirm" }));
		await waitFor(() => expect(mocks.stackUpdate).toHaveBeenCalledTimes(2));
		expect(mocks.stackUpdate).toHaveBeenLastCalledWith({
			id: "h-web",
			tellApp: false,
		});
	});

	it("shows what a told app gets and what a developer needs", async () => {
		const user = userEvent.setup();
		renderCard([told()]);
		const dialog = await open(user);
		within(dialog).getByText("external (also for you and your guests)");
		expect(await within(dialog).findByDisplayValue(KEYS)).toBeTruthy();
		expect(within(dialog).getByDisplayValue(CLIENT)).toBeTruthy();
	});

	it("asks for the owner's word where neod cannot see what else reaches the app", async () => {
		mocks.machineUpdate.mockImplementation(
			async (input: { confirmNoOtherWay?: boolean }) => {
				if (!input.confirmNoOtherWay)
					throw trpcError(
						"neod cannot see what else reaches web.example.org. Whoever reaches the app past neod can claim to be anyone: confirm that only neod reaches it.",
						"INVALID",
					);
				return [];
			},
		);
		const user = userEvent.setup();
		renderCard([behind()], "machine");
		const dialog = await open(user);
		await user.click(tell(dialog));
		const word = await within(dialog).findByRole("checkbox", {
			name: "I have checked that the app at web.example.org is reachable only through this address",
		});
		const go = within(dialog).getByRole("button", {
			name: "Tell the app",
		}) as HTMLButtonElement;
		expect(go.disabled).toBe(true);
		await user.click(word);
		await user.click(go);
		await waitFor(() =>
			expect(mocks.machineUpdate).toHaveBeenLastCalledWith({
				id: "h-web",
				tellApp: true,
				confirmNoOtherWay: true,
			}),
		);
		expect(mocks.stackUpdate).not.toHaveBeenCalled();
	});

	it("shows the server's reason where the app cannot be told", async () => {
		const reason =
			"web.example.org leads to an app with a direct port (8096). Anyone on your network can send it the headers neod would send. Remove the direct port first.";
		mocks.stackUpdate.mockRejectedValue(trpcError(reason, "INVALID"));
		const user = userEvent.setup();
		renderCard([behind()]);
		const dialog = await open(user);
		await user.click(tell(dialog));
		expect(await within(dialog).findByRole("alert")).toHaveProperty(
			"textContent",
			expect.stringContaining(reason),
		);
		expect(within(dialog).queryByRole("checkbox")).toBeNull();
	});

	it("says that a held name is not opened, and why", async () => {
		const user = userEvent.setup();
		renderCard([told({ held: "direct-port" })]);
		const dialog = await open(user);
		within(dialog).getByText("neod does not open the app at this address");
		within(dialog).getByText(/also has a direct port/);
	});

	it("takes the owner's word for a held name", async () => {
		const user = userEvent.setup();
		renderCard([told({ held: "unconfirmed" })], "machine");
		const dialog = await open(user);
		await user.click(
			within(dialog).getByRole("checkbox", {
				name: "I have checked that the app at web.example.org is reachable only through this address",
			}),
		);
		await user.click(
			within(dialog).getByRole("button", { name: "Tell the app" }),
		);
		await waitFor(() =>
			expect(mocks.machineUpdate).toHaveBeenCalledWith({
				id: "h-web",
				tellApp: true,
				confirmNoOtherWay: true,
			}),
		);
	});

	it.each([
		{
			got: { ok: true, status: 302, ms: 40, error: null, accessSignIn: true },
			title: "Good",
			row: "Cloudflare’s sign-in page. Nothing reaches neod before it.",
		},
		{
			got: { ok: true, status: 200, ms: 40, error: null },
			title: "Not behind Cloudflare’s sign-in",
			row: "Answered 200, not with Cloudflare’s sign-in page.",
		},
		{
			got: { ok: true, status: 403, ms: 40, error: null },
			title: "Refused",
			row: "Answered 403, not with Cloudflare’s sign-in page.",
		},
		{
			got: { ok: false, status: null, ms: 10_000, error: "no answer in 10 s" },
			title: "Not checked",
			row: "no answer in 10 s",
		},
	])("Check says what was answered: $title", async ({ got, title, row }) => {
		mocks.stackTest.mockResolvedValue(got);
		const user = userEvent.setup();
		renderCard([behind()]);
		const dialog = await open(user);
		await user.click(within(dialog).getByRole("button", { name: "Check" }));
		expect(await within(dialog).findByText(title)).toBeTruthy();
		within(dialog).getByText(row);
		within(dialog).getByText("https://web.example.org");
		expect(mocks.stackTest).toHaveBeenCalledWith({ id: "h-web" });
	});

	it("has no accessibility violations", async () => {
		const user = userEvent.setup();
		const { baseElement } = renderCard([told()]);
		await open(user);
		expect((await axe(baseElement)).violations).toEqual([]);
	});
});

import type { SignInAddress } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ToastProvider } from "@/components/ui/toast";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { AddressBadges } from "./AddressBadges";
import { address, list, policy, ROUTE } from "./fixtures";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	get: vi.fn(),
	list: vi.fn(),
}));
vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		network: {
			gateway: {
				route: {
					get: { query: mocks.get },
					list: { query: mocks.list },
				},
			},
		},
	},
}));

let stored: SignInAddress;

beforeEach(() => {
	stored = address({ guests: [] });
	mocks.features.mockReset().mockResolvedValue(["app-login", "gateway"]);
	mocks.get.mockReset().mockImplementation(async () => stored);
	mocks.list.mockReset().mockImplementation(async () => list(stored));
});

function show(routeId = ROUTE) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>
			<ToastProvider>
				<ConfirmProvider>
					<AddressBadges routeId={routeId} />
				</ConfirmProvider>
			</ToastProvider>
		</QueryClientProvider>,
	);
}

const texts = () => screen.queryAllByRole("button").map((b) => b.textContent);

describe("AddressBadges", () => {
	it.each<[string, Partial<SignInAddress>, string[]]>([
		["only you", { guests: [] }, ["Sign in with neod", "Only you"]],
		["guests", { guests: ["a", "b"] }, ["Sign in with neod", "2 guests"]],
		["desktop", { auth: "neo", policy: null }, ["Only in the neod desktop"]],
		["open", { auth: "none", policy: null }, ["No sign-in at neod"]],
		[
			"told, home, paths, not live",
			{
				guests: [],
				identity: "told",
				policy: policy({ tellApp: true, openPaths: ["/api/*"] }),
				live: false,
			},
			[
				"Sign in with neod",
				"Only you",
				"App learns who",
				"Paths for phone apps",
				"Not live yet",
			],
		],
		[
			"open at home",
			{ guests: [], policy: policy({ skipLan: true }) },
			["Sign in with neod", "Only you", "Open at home"],
		],
	])("shows the badges of a %s address", async (_name, over, want) => {
		stored = address(over);
		show();
		await waitFor(() => expect(texts()).toEqual(want));
	});

	it("opens the sign-in settings of its address from any badge", async () => {
		show();
		await userEvent
			.setup()
			.click(await screen.findByRole("button", { name: "Only you" }));
		expect(
			await screen.findByRole("dialog", { name: "Edit spotify" }),
		).toBeTruthy();
		expect(mocks.get).toHaveBeenCalledWith({ id: ROUTE });
	});

	it("shows nothing for an address the list does not hold", async () => {
		const { container } = show("bbbbbbbbbbbb");
		await waitFor(() => expect(mocks.list).toHaveBeenCalled());
		expect(container.querySelector("button")).toBeNull();
	});

	it("leaves a way to the settings when the list cannot be read", async () => {
		mocks.list.mockReset().mockRejectedValue(trpcError("Boom", "INTERNAL"));
		show();
		expect(
			await screen.findByRole("button", { name: "Sign-in settings" }),
		).toBeTruthy();
	});

	it("asks nothing while the feature is off", async () => {
		mocks.features.mockResolvedValue(["gateway"]);
		const { container } = show();
		await waitFor(() => expect(mocks.features).toHaveBeenCalled());
		expect(container.querySelector("button")).toBeNull();
		expect(mocks.list).not.toHaveBeenCalled();
	});
});

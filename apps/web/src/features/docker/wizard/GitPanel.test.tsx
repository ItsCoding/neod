import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { mockViewport } from "@/test/media";
import { GitPanel } from "./GitPanel";
import type { WizardState } from "./state";

const mocks = vi.hoisted(() => ({
	features: vi.fn(),
	testAccess: vi.fn(),
	deployKey: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		features: { list: { query: mocks.features } },
		stacks: {
			git: {
				testAccess: { mutate: mocks.testAccess },
				deployKey: { mutate: mocks.deployKey },
			},
		},
	},
}));

const FP_A = "SHA256:uNiVztksCsDhcc0u9e8BujQXVUpKZIDTMczCvj3tD2s";
const FP_B = "SHA256:p2QAMXNIC1TJYWeIOttrVc98/R1BUFWu3/LiyKgUfQM";
const UNKNOWN = {
	ok: false,
	head: null,
	error: `Confirm the host key of github.com: ${FP_A}, ${FP_B}`,
	hostKey: {
		fingerprint: FP_A,
		known: false,
		host: "github.com",
		fingerprints: [FP_A, FP_B],
	},
};

function Harness() {
	const [git, setGit] = useState<WizardState["git"]>({
		url: "git@github.com:owner/repo.git",
		branch: "main",
		path: "compose.yaml",
		auth: "deployKey",
		auto: "poll",
		pollMinutes: 5,
		test: { state: "idle" },
		draftId: "d".repeat(22),
	});
	return (
		<GitPanel
			git={git}
			onChange={(patch) => setGit((g) => ({ ...g, ...patch }))}
		/>
	);
}

function renderPanel() {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	return render(
		<QueryClientProvider client={queryClient}>
			<main>
				<Harness />
			</main>
		</QueryClientProvider>,
	);
}

beforeEach(() => {
	mocks.features.mockReset().mockResolvedValue(["docker", "docker.git"]);
	mocks.testAccess.mockReset().mockResolvedValue(UNKNOWN);
	mocks.deployKey.mockReset().mockResolvedValue({
		publicKey: "ssh-ed25519 AAAA neod",
		fingerprint: "SHA256:deploykey",
		draftId: "d".repeat(22),
	});
	mockViewport(true);
});

const TRUST = { name: "Trust this host key and test again" };

describe("GitPanel host key confirmation", () => {
	it("shows the host and every offered fingerprint, trusts nothing by itself, and sends no trustHost on the first test", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		expect(await screen.findByRole("button", TRUST)).toBeTruthy();
		expect(
			screen.getByText(/Confirm the host key of github\.com/),
		).toBeTruthy();
		expect(screen.getByText(FP_A)).toBeTruthy();
		expect(screen.getByText(FP_B)).toBeTruthy();
		expect(screen.getByText(/Compare the fingerprints/)).toBeTruthy();
		expect(screen.getByText(/docs\.github\.com/)).toBeTruthy();
		// nothing happened after the first answer: one call, without trustHost
		expect(mocks.testAccess).toHaveBeenCalledTimes(1);
		expect(mocks.testAccess.mock.calls[0]?.[0]).not.toHaveProperty("trustHost");
	});

	it("the button sends trustHost true and then shows the normal success state", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		mocks.testAccess.mockResolvedValue({
			ok: true,
			head: "abc1234",
			error: null,
			hostKey: { fingerprint: FP_A, known: true },
		});
		await user.click(await screen.findByRole("button", TRUST));
		await waitFor(() => expect(mocks.testAccess).toHaveBeenCalledTimes(2));
		expect(mocks.testAccess.mock.calls[1]?.[0]).toMatchObject({
			url: "ssh://git@github.com/owner/repo.git",
			trustHost: true,
			// exactly what was on screen
			trustFingerprints: [FP_A, FP_B],
		});
		expect(await screen.findByText("Connected")).toBeTruthy();
		expect(screen.queryByRole("button", TRUST)).toBeNull();
	});

	it("a key that changed between the scans warns, offers no trust button, and a plain test again shows the fresh fingerprints", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		const FP_C = "SHA256:9Zy8Xw7Vu6Ts5Rq4Po3Nm2Lk1Jh0Gf9Ed8Cb7Ba6Zz";
		mocks.testAccess.mockResolvedValue({
			ok: false,
			head: null,
			error: "The host key changed since you looked; test again",
			hostKey: {
				fingerprint: FP_C,
				known: false,
				host: "github.com",
				fingerprints: [FP_C],
				changedSinceSeen: true,
			},
		});
		await user.click(await screen.findByRole("button", TRUST));
		expect(await screen.findByText(FP_C)).toBeTruthy();
		expect(screen.queryByText(FP_A)).toBeNull();
		expect(screen.getByText(/changed since you looked/)).toBeTruthy();
		// a key that changes within seconds is not offered for trust
		expect(screen.queryByRole("button", TRUST)).toBeNull();
		// a plain test again scans anew and trusts nothing; what it offers is asked about as usual
		mocks.testAccess.mockClear();
		mocks.testAccess.mockResolvedValue({
			...UNKNOWN,
			hostKey: { ...UNKNOWN.hostKey, fingerprint: FP_C, fingerprints: [FP_C] },
		});
		await user.click(screen.getByRole("button", { name: "Test again" }));
		await waitFor(() => expect(mocks.testAccess).toHaveBeenCalledTimes(1));
		expect(mocks.testAccess.mock.calls[0]?.[0]).not.toHaveProperty("trustHost");
		expect(mocks.testAccess.mock.calls[0]?.[0]).not.toHaveProperty(
			"trustFingerprints",
		);
		expect(await screen.findByRole("button", TRUST)).toBeTruthy();
		expect(screen.getByText(FP_C)).toBeTruthy();
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("a failure after the confirmation is shown as a failure, without another button", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		mocks.testAccess.mockResolvedValue({
			ok: false,
			head: null,
			error: "Permission denied (publickey)",
			hostKey: { fingerprint: FP_A, known: true },
		});
		await user.click(await screen.findByRole("button", TRUST));
		expect(await screen.findByText(/Permission denied/)).toBeTruthy();
		expect(screen.queryByRole("button", TRUST)).toBeNull();
	});

	it("a changed host key (known) has no confirm button, only the error", async () => {
		mocks.testAccess.mockResolvedValue({
			ok: false,
			head: null,
			error: "Host key verification failed: the key of github.com changed",
			hostKey: { fingerprint: FP_A, known: true },
		});
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		expect(await screen.findByText(/key of github\.com changed/)).toBeTruthy();
		expect(screen.queryByRole("button", TRUST)).toBeNull();
		expect(mocks.testAccess).toHaveBeenCalledTimes(1);
	});

	it("asks for the key and tests with the setup's own draft id", async () => {
		const user = userEvent.setup();
		renderPanel();
		await screen.findByDisplayValue("ssh-ed25519 AAAA neod");
		expect(mocks.deployKey).toHaveBeenCalledWith({ draftId: "d".repeat(22) });
		await user.click(screen.getByRole("button", { name: "Test access" }));
		expect(mocks.testAccess).toHaveBeenCalledWith(
			expect.objectContaining({ draftId: "d".repeat(22) }),
		);
	});

	it("changing the URL drops the question", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		await screen.findByRole("button", TRUST);
		await user.type(screen.getByLabelText("Repository URL"), "x");
		expect(screen.queryByRole("button", TRUST)).toBeNull();
	});

	it("has no accessibility violations while it asks", async () => {
		const user = userEvent.setup();
		renderPanel();
		await user.click(
			await screen.findByRole("button", { name: "Test access" }),
		);
		await screen.findByRole("button", TRUST);
		const results = await axe(document.body);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

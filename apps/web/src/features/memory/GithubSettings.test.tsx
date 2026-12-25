import "@/test/locale-en-gb";
import { MEMORY_TIMELINE_DEFAULTS, type MemoryGithubStatus } from "@neo/shared";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { computer } from "./fixtures";
import { type Api, makeApi, renderMemory } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

const AT = new Date("2026-12-24T10:02:00").getTime();
const EARLIER = new Date("2026-12-22T09:00:00").getTime();

const status = (
	patch: Partial<MemoryGithubStatus> = {},
): MemoryGithubStatus => ({
	on: true,
	keys: [],
	repos: [],
	...patch,
});

beforeEach(() => {
	cleanup();
	vi.resetAllMocks();
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(new Date("2026-12-24T12:00:00"));
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["memory"]);
	api.memory.projects.list.query.mockResolvedValue([]);
	api.memory.computers.list.query.mockResolvedValue([computer()]);
	api.memory.agentFiles.rights.query.mockResolvedValue({
		assistant: true,
		computers: [],
	});
	api.memory.storage.get.query.mockResolvedValue({
		sessions: 3,
		projects: 1,
		bytes: 240_000_000,
		indexBytes: 0,
		freeBytes: 212_000_000_000,
		nasFolder: null,
		settings: { keepMonths: 12, location: "disk" },
		move: null,
		rebuildPercent: null,
		index: {
			model: { state: "ready", doneBytes: 0, totalBytes: 0 },
			rowsLeft: 0,
			meaningLeft: 0,
			meaningTotal: 0,
			secondsLeft: null,
			paused: null,
			setAside: 0,
		},
		exportPercent: null,
	});
	api.memory.timeline.settings.query.mockResolvedValue(
		MEMORY_TIMELINE_DEFAULTS,
	);
	for (const call of ["setOn", "setKey", "removeKey", "checkNow"] as const)
		api.memory.github[call].mutate.mockResolvedValue(undefined);
});

const group = () => screen.findByRole("region", { name: "GitHub" });

async function open(found: MemoryGithubStatus) {
	api.memory.github.status.query.mockResolvedValue(found);
	renderMemory("/memory/storage");
	return group();
}

describe("asking GitHub, in the settings", () => {
	test("off: only the switch, which switches it on", async () => {
		const card = await open(status({ on: false }));
		expect(within(card).queryByLabelText("GitHub key")).toBeNull();
		await userEvent.click(
			within(card).getByRole("switch", {
				name: "Ask GitHub about pull requests",
			}),
		);
		expect(api.memory.github.setOn.mutate).toHaveBeenCalledWith({ on: true });
	});

	test("no key yet: a key is saved for the account the repository is of", async () => {
		const card = await open(
			status({
				repos: [
					{ repository: "example-user/garden", via: null, problem: "no-key" },
				],
			}),
		);
		expect(card.textContent).toContain("No key yet");
		expect(card.textContent).toContain("Pull requests: read");
		const field = within(card).getByLabelText("GitHub key");
		expect(field.getAttribute("type")).toBe("password");
		await userEvent.type(field, "github_pat_value");
		await userEvent.click(within(card).getByRole("button", { name: "Save" }));
		expect(api.memory.github.setKey.mutate).toHaveBeenCalledWith({
			owner: "example-user",
			key: "github_pat_value",
		});
		await waitFor(() => expect((field as HTMLInputElement).value).toBe(""));
	});

	test("what each repository is asked with, and why one is not", async () => {
		const card = await open(
			status({
				keys: [{ owner: "example-user", endsIn: "4f2a", addedAt: EARLIER }],
				repos: [
					{ repository: "example-user/garden", via: "key", checkedAt: AT },
					{
						repository: "example-user/invoice-tool",
						via: "stack",
						stack: "invoice-tool",
						checkedAt: AT,
					},
					{
						repository: "example-user/recipe-site",
						via: null,
						problem: "no-access",
					},
				],
			}),
		);
		expect(card.textContent).toContain("Ends in 4f2a. Added 22 December.");
		expect(card.textContent).toContain("Your key. Asked today 10:02.");
		expect(card.textContent).toContain(
			"Token of the stack invoice-tool, used for this repository only. Asked today 10:02.",
		);
		expect(card.textContent).toContain(
			"The key cannot read this repository. As your computers saw it.",
		);
		expect(within(card).queryByLabelText("GitHub key")).toBeNull();
		await userEvent.click(
			within(card).getByRole("button", { name: "Check now" }),
		);
		expect(api.memory.github.checkNow.mutate).toHaveBeenCalled();
		await userEvent.click(within(card).getByRole("button", { name: "Remove" }));
		expect(api.memory.github.removeKey.mutate).toHaveBeenCalledWith({
			owner: "example-user",
		});
	});

	test("a key GitHub refuses says since when, and takes a new one", async () => {
		const card = await open(
			status({
				keys: [
					{
						owner: "example-user",
						endsIn: "4f2a",
						addedAt: EARLIER,
						refusedSince: EARLIER,
					},
				],
				repos: [
					{
						repository: "example-user/garden",
						via: null,
						checkedAt: EARLIER,
						problem: "refused",
					},
				],
			}),
		);
		expect(card.textContent).toContain(
			"GitHub has not accepted your key since Tuesday 22 December",
		);
		expect(card.textContent).toContain("A new key for example-user");
		expect(card.textContent).toContain("Last asked Tuesday 22 December.");
	});
});

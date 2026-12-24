import type { FilesRestorePlan } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApprovalCard } from "./ApprovalCard";
import { parseRollbackCall } from "./RollbackApproval";
import type { ApprovalView } from "./tools";

// final review I-2: a stack_rollback that puts the stack's files back always asks, and its card lists the files (the server's
// dry run), like the card of files_delete lists the paths.

const mocks = vi.hoisted(() => ({ plan: vi.fn() }));

vi.mock("@/lib/trpc", () => ({
	trpcClient: { stacks: { filesRestorePlan: { query: mocks.plan } } },
}));

const PLAN: FilesRestorePlan = {
	versioned: true,
	note: null,
	replace: ["app/main.txt"],
	create: ["old.txt"],
	delete: ["new.txt", "notes/todo.md"],
	total: 4,
};

const view = (patch: Partial<ApprovalView> = {}): ApprovalView => ({
	approvalId: "a1",
	toolCallId: "a1",
	tool: "stack_rollback",
	status: "wait",
	title: "Roll back web to revision 2",
	command: null,
	details: '{\n  "name": "web",\n  "rev": 2,\n  "restoreFiles": true\n}',
	machine: null,
	risk: "always",
	canGrant: false,
	web: null,
	canGrantWeb: false,
	lines: null,
	output: null,
	failure: null,
	input: { name: "web", rev: 2, restoreFiles: true },
	...patch,
});

function withQueries(node: ReactNode) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return render(
		<QueryClientProvider client={client}>{node}</QueryClientProvider>,
	);
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.plan.mockResolvedValue(PLAN);
});

describe("parseRollbackCall", () => {
	it("understands a stack_rollback that restores files, nothing else", () => {
		expect(
			parseRollbackCall("stack_rollback", {
				name: "web",
				rev: 2,
				restoreFiles: true,
			}),
		).toEqual({ name: "web", rev: 2 });
		for (const [tool, input] of [
			["stack_rollback", { name: "web", rev: 2 }],
			["stack_rollback", { name: "web", rev: 2, restoreFiles: false }],
			["stack_rollback", { name: "web", rev: -1, restoreFiles: true }],
			["stack_rollback", { name: "web", rev: 1.5, restoreFiles: true }],
			["stack_rollback", { name: 5, rev: 2, restoreFiles: true }],
			["stack_rollback", null],
			["stack_deploy", { name: "web", rev: 2, restoreFiles: true }],
		] as const) {
			expect(
				parseRollbackCall(tool, input),
				`${tool} ${JSON.stringify(input)}`,
			).toBeNull();
		}
	});
});

describe("the approval card of a rollback that restores files", () => {
	it("lists the files the rollback replaces, creates and deletes, from the server's dry run", async () => {
		const { container } = withQueries(
			<ApprovalCard
				view={view()}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		await waitFor(() => expect(screen.getByText("notes/todo.md")).toBeTruthy());
		expect(mocks.plan).toHaveBeenCalledWith({ name: "web", rev: 2 });
		for (const path of ["app/main.txt", "old.txt", "new.txt"])
			expect(screen.getByText(path)).toBeTruthy();
		expect(screen.getByText("Will be deleted")).toBeTruthy();
		expect(screen.getByText(/stack web to r2/)).toBeTruthy();
		// the files list replaces the input's JSON
		expect(container.querySelector("pre.asst-cmd")).toBeNull();
	});

	it("after the answer it does not read the plan again (the files have changed by then)", () => {
		withQueries(
			<ApprovalCard
				view={view({ status: "ran" })}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		expect(mocks.plan).not.toHaveBeenCalled();
		expect(screen.getByText(/as they were in r2/)).toBeTruthy();
	});

	it("a rollback without restoreFiles keeps the card as it was", () => {
		const { container } = withQueries(
			<ApprovalCard
				view={view({ input: { name: "web", rev: 2 }, risk: "safe" })}
				access={{ kind: "actionable" }}
				onAnswer={async () => undefined}
			/>,
		);
		expect(mocks.plan).not.toHaveBeenCalled();
		expect(container.querySelector("pre.asst-cmd")?.textContent).toContain(
			'"rev": 2',
		);
	});
});

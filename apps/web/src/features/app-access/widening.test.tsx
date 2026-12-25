import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { confirmRequiredError, trpcError } from "@/test/errors";
import { openingOf, useWidening } from "./widening";

const api = vi.hoisted(() => ({
	auth: {
		confirm: { mutate: vi.fn() },
		status: { query: vi.fn() },
	},
	totp: { status: { query: vi.fn() } },
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const WHAT =
	"wiki.lab.example.com asks for sign-in with neod, and web would be open beside it";
const refusal = () =>
	trpcError(
		`${WHAT}. Send widen: true (your password is asked), or switch the sign-in of wiki.lab.example.com off first.`,
		"INVALID",
	);

const run = vi.fn();

let options: Parameters<ReturnType<typeof useWidening>>[1];

function Harness() {
	const widening = useWidening();
	const [out, setOut] = useState("");
	return (
		<>
			<button
				type="button"
				onClick={() => {
					widening(run, options).then(
						(value) => setOut(`done ${value}`),
						(cause: Error) => setOut(`failed ${cause.message}`),
					);
				}}
			>
				Go
			</button>
			<output>{out}</output>
		</>
	);
}

function start() {
	render(
		<QueryClientProvider
			client={
				new QueryClient({ defaultOptions: { queries: { retry: false } } })
			}
		>
			<ConfirmProvider>
				<Harness />
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	fireEvent.click(screen.getByRole("button", { name: "Go" }));
}

const password = async () => {
	fireEvent.change(await screen.findByLabelText("Password"), {
		target: { value: "pw" },
	});
	const confirm = screen.getByRole("button", { name: "Confirm" });
	await waitFor(() =>
		expect((confirm as HTMLButtonElement).disabled).toBe(false),
	);
	fireEvent.click(confirm);
};

beforeEach(() => {
	options = undefined;
	run.mockReset();
	api.auth.confirm.mutate.mockReset().mockResolvedValue({ csrfToken: "c" });
	api.auth.status.query.mockReset().mockResolvedValue({});
	api.totp.status.query.mockReset().mockResolvedValue({ enabled: false });
});

describe("openingOf", () => {
	it("reads what would open from the server's refusal", () => {
		expect(openingOf(refusal())).toBe(`${WHAT}.`);
	});

	it("is nothing for every other failure", () => {
		expect(openingOf(trpcError("That name is taken.", "INVALID"))).toBeNull();
		expect(openingOf(confirmRequiredError())).toBeNull();
		expect(openingOf(new Error("Send widen: true"))).toBeNull();
	});
});

describe("useWidening", () => {
	it("runs a call that opens nothing once, without widen and without a question", async () => {
		run.mockResolvedValue("ok");
		start();
		await screen.findByText("done ok");
		expect(run.mock.calls).toEqual([[{}]]);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says what would open, asks for the password and only then sends widen", async () => {
		run.mockImplementation(async (extra: { widen?: true }) => {
			if (!extra.widen) throw refusal();
			return "ok";
		});
		start();
		await screen.findByRole("dialog", { name: "Confirm it's you" });
		expect(screen.getByText(`${WHAT}.`)).toBeTruthy();
		expect(run).toHaveBeenCalledTimes(1);
		await password();
		await screen.findByText("done ok");
		expect(api.auth.confirm.mutate).toHaveBeenCalledTimes(1);
		expect(run.mock.calls).toEqual([[{}], [{ widen: true }]]);
	});

	it("sends nothing more when the question is cancelled", async () => {
		run.mockRejectedValue(refusal());
		start();
		await screen.findByRole("dialog", { name: "Confirm it's you" });
		fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
		await screen.findByText("failed Sign-in confirmation cancelled");
		expect(run).toHaveBeenCalledTimes(1);
	});

	it("passes on any other failure", async () => {
		run.mockRejectedValue(trpcError("That name is taken.", "INVALID"));
		start();
		await screen.findByText("failed That name is taken.");
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("still asks for the password of a call that needs one by itself", async () => {
		run.mockImplementationOnce(async () => {
			throw confirmRequiredError();
		});
		run.mockResolvedValue("ok");
		start();
		await password();
		await screen.findByText("done ok");
		expect(run.mock.calls).toEqual([[{}], [{}]]);
	});
});

describe("the caller's own lines", () => {
	it("are listed under the server's sentence, which is never left out", async () => {
		options = { summary: ["Kim Example can open wiki."] };
		run.mockRejectedValueOnce(refusal()).mockResolvedValue("ok");
		start();
		await screen.findByLabelText("Password");
		expect(screen.getAllByRole("listitem").map((li) => li.textContent)).toEqual(
			[`${WHAT}.`, "Kim Example can open wiki."],
		);
		await password();
		await screen.findByText("done ok");
	});
});

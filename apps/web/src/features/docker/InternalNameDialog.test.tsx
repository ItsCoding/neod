import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmProvider } from "@/features/auth/ConfirmDialog";
import { trpcError } from "@/test/errors";
import { InternalNameDialog } from "./InternalNameDialog";
import { internalName } from "./test-fixtures";

const mocks = vi.hoisted(() => ({
	add: vi.fn(),
	update: vi.fn(),
}));

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		stacks: {
			publishing: {
				addInternal: { mutate: mocks.add },
				updateInternal: { mutate: mocks.update },
			},
		},
	},
}));

const TARGETS = [
	{ service: "web", port: 8080 },
	{ service: "api", port: 9000 },
];

function renderDialog(
	props: Partial<Parameters<typeof InternalNameDialog>[0]> = {},
) {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const onOpenChange = vi.fn();
	render(
		<QueryClientProvider client={queryClient}>
			<ConfirmProvider>
				<InternalNameDialog
					open
					onOpenChange={onOpenChange}
					stackName="webapp"
					targets={TARGETS}
					suggest="webapp"
					desktop={false}
					{...props}
				/>
			</ConfirmProvider>
		</QueryClientProvider>,
	);
	return { onOpenChange };
}

beforeEach(() => {
	mocks.add.mockReset().mockResolvedValue({});
	mocks.update.mockReset().mockResolvedValue({});
});

describe("InternalNameDialog", () => {
	it("suggests the given name and offers every service port of the stack", async () => {
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		expect(
			(within(dialog).getByLabelText("Name") as HTMLInputElement).value,
		).toBe("webapp");
		const service = within(dialog).getByLabelText("Service");
		expect(
			within(service).getByRole("option", { name: "web : 8080" }),
		).toBeTruthy();
		expect(
			within(service).getByRole("option", { name: "api : 9000" }),
		).toBeTruthy();
	});

	it("refuses a name that is not a DNS label", async () => {
		const user = userEvent.setup();
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		await user.clear(within(dialog).getByLabelText("Name"));
		await user.type(within(dialog).getByLabelText("Name"), "web_app");
		expect(
			within(dialog).getByText(
				"Use only a-z, 0-9 and hyphens (no dots or spaces).",
			),
		).toBeTruthy();
		expect(
			(
				within(dialog).getByRole("button", {
					name: "Add name",
				}) as HTMLButtonElement
			).disabled,
		).toBe(true);
	});

	it("adds the name with the chosen service port and access", async () => {
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog();
		const dialog = await screen.findByRole("dialog");
		await user.selectOptions(
			within(dialog).getByLabelText("Service"),
			"api:9000",
		);
		await user.selectOptions(
			within(dialog).getByLabelText("Allowed networks"),
			"tailnet",
		);
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add).toHaveBeenCalledWith({
			name: "webapp",
			label: "webapp",
			service: "api",
			port: 9000,
			access: { kind: "tailnet" },
			auth: "none",
		});
		await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
	});

	it("custom networks are sent as a list of CIDR ranges", async () => {
		const user = userEvent.setup();
		renderDialog();
		const dialog = await screen.findByRole("dialog");
		await user.selectOptions(
			within(dialog).getByLabelText("Allowed networks"),
			"cidrs",
		);
		await user.type(
			within(dialog).getByLabelText("Networks"),
			"192.168.1.0/24, 100.64.0.0/10",
		);
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add.mock.calls[0]?.[0].access).toEqual({
			kind: "cidrs",
			cidrs: ["192.168.1.0/24", "100.64.0.0/10"],
		});
	});

	it("only through the neod desktop is sent as auth neod when the desktop is on", async () => {
		const user = userEvent.setup();
		renderDialog({ desktop: true });
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("switch", {
				name: "Only through the neod desktop",
			}),
		);
		await user.click(within(dialog).getByRole("button", { name: "Add name" }));
		await waitFor(() => expect(mocks.add).toHaveBeenCalledTimes(1));
		expect(mocks.add.mock.calls[0]?.[0].auth).toBe("neo");
	});

	it("saving an edit updates that name by its id and leaves the stack alone", async () => {
		const user = userEvent.setup();
		renderDialog({
			edit: internalName({
				label: "webapp-api",
				id: "r2",
				service: "api",
				port: 9000,
				routeId: "bbbbbbbbbbbb",
			}),
			suggest: "",
		});
		const dialog = await screen.findByRole("dialog");
		const label = within(dialog).getByLabelText("Name") as HTMLInputElement;
		expect(label.value).toBe("webapp-api");
		await user.clear(label);
		await user.type(label, "api-v2");
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(mocks.update).toHaveBeenCalledWith({
			name: "webapp",
			id: "r2",
			label: "api-v2",
			service: "api",
			port: 9000,
			access: { kind: "any" },
		});
		expect(mocks.add).not.toHaveBeenCalled();
	});

	const signInName = () =>
		internalName({
			label: "webapp",
			id: "r1",
			auth: "login",
			routeId: "aaaaaaaaaaaa",
		});

	it("saving a name that asks for sign-in sends no auth", async () => {
		const user = userEvent.setup();
		renderDialog({ edit: signInName(), desktop: true });
		const dialog = await screen.findByRole("dialog");
		expect(
			within(dialog).getByText("This address asks for sign-in with neod."),
		).toBeTruthy();
		expect(within(dialog).queryByRole("switch")).toBeNull();
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		await waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(1));
		expect(Object.keys(mocks.update.mock.calls[0]?.[0])).not.toContain("auth");
	});

	it("a refused save shows the server's words and saves once", async () => {
		mocks.update.mockRejectedValue(
			trpcError(
				"This address asks for sign-in with neod. Reload neod and change it under Sign-in.",
				"BAD_REQUEST",
			),
		);
		const user = userEvent.setup();
		const { onOpenChange } = renderDialog({
			edit: signInName(),
			desktop: true,
		});
		const dialog = await screen.findByRole("dialog");
		await user.click(
			within(dialog).getByRole("button", { name: "Save changes" }),
		);
		expect(
			await within(dialog).findByText(/Reload neod and change it/),
		).toBeTruthy();
		expect(mocks.update).toHaveBeenCalledTimes(1);
		expect(screen.getAllByRole("dialog")).toHaveLength(1);
		expect(onOpenChange).not.toHaveBeenCalled();
	});
});

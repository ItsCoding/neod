import { DEFAULT_TARGETS } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { trpcError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { status, stored } from "./fixtures";
import { TargetEditor } from "./TargetEditor";
import { makeApi, renderConnectivity } from "./test-utils";

const api = vi.hoisted(() => ({}) as import("./test-utils").Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

/** Every default, as the server would list it. */
const allDefaults = DEFAULT_TARGETS.map((d, position) => ({
	id: d.id,
	position,
	name: d.input.name,
	kind: d.input.kind,
	group: d.input.group,
	host: d.input.host ?? null,
	port: d.input.port ?? null,
	url: d.input.url ?? null,
	expectStatus: d.input.expectStatus ?? null,
	query: d.input.query ?? null,
	builtin: d.input.builtin ?? null,
	intervalSec: d.input.intervalSec ?? 30,
	timeoutMs: d.input.timeoutMs ?? 3000,
	threshold: d.input.threshold ?? 3,
	enabled: d.input.enabled ?? true,
	isDefault: true,
}));

beforeEach(() => {
	mockViewport(true);
	Object.assign(api, makeApi());
	api.features.list.query.mockResolvedValue(["home", "activity"]);
	api.connectivity.status.query.mockResolvedValue(status());
	api.connectivity.watch.subscribe.mockReturnValue({ unsubscribe: vi.fn() });
	api.connectivity.targets.list.query.mockResolvedValue(allDefaults);
	api.connectivity.settings.get.query.mockResolvedValue({ quorum: 2 });
	api.connectivity.targets.create.mutate.mockResolvedValue({});
	api.connectivity.targets.update.mutate.mockResolvedValue({});
	api.connectivity.targets.remove.mutate.mockResolvedValue({ ok: true });
	api.connectivity.targets.resetDefaults.mutate.mockResolvedValue({ added: 1 });
	api.connectivity.settings.set.mutate.mockResolvedValue({ quorum: 3 });
});

const open = async () => {
	const user = userEvent.setup();
	renderConnectivity(<TargetEditor />);
	await screen.findByText("Cloudflare 1.1.1.1");
	return user;
};

describe("TargetEditor list", () => {
	it("lists the checks with what they reach and how many of 30 are used", async () => {
		await open();
		expect(screen.getByText("9 of 30")).toBeTruthy();
		expect(screen.getByText("1.1.1.1")).toBeTruthy();
		expect(screen.getByText("cp.cloudflare.com/generate_204")).toBeTruthy();
		expect(screen.getByText("The Cloudflare tunnel")).toBeTruthy();
	});

	it("offers to put the standard checks back only when one is missing, and does", async () => {
		api.connectivity.targets.list.query.mockResolvedValue(stored);
		const user = await open();
		await user.click(
			screen.getByRole("button", { name: "Put the standard checks back" }),
		);
		await waitFor(() =>
			expect(api.connectivity.targets.resetDefaults.mutate).toHaveBeenCalled(),
		);
	});

	it("does not offer it while every standard check is there", async () => {
		await open();
		expect(
			screen.queryByRole("button", { name: "Put the standard checks back" }),
		).toBeNull();
	});

	it("switching a check off sends the whole check with enabled false", async () => {
		const user = await open();
		await user.click(
			screen.getByRole("switch", { name: "Cloudflare 1.1.1.1 switched on" }),
		);
		await waitFor(() =>
			expect(api.connectivity.targets.update.mutate).toHaveBeenCalledWith({
				id: "default-cloudflare",
				target: expect.objectContaining({
					name: "Cloudflare 1.1.1.1",
					kind: "icmp",
					host: "1.1.1.1",
					enabled: false,
				}),
			}),
		);
		const sent =
			api.connectivity.targets.update.mutate.mock.calls[0]?.[0].target;
		expect(sent).not.toHaveProperty("id");
		expect(sent).not.toHaveProperty("isDefault");
	});

	it("a check switch shows its new value at once, is off until the server answers, and cannot be sent twice", async () => {
		let answer: () => void = () => {};
		api.connectivity.targets.update.mutate.mockImplementation(
			() =>
				new Promise((resolve) => {
					answer = () => resolve({});
				}),
		);
		const user = await open();
		const sw = screen.getByRole("switch", {
			name: "Cloudflare 1.1.1.1 switched on",
		}) as HTMLInputElement;
		expect(sw.checked).toBe(true);
		await user.click(sw);
		await waitFor(() => expect(sw.checked).toBe(false));
		expect(sw.disabled).toBe(true);
		await user.click(sw);
		expect(api.connectivity.targets.update.mutate).toHaveBeenCalledTimes(1);
		api.connectivity.targets.list.query.mockResolvedValue(
			allDefaults.map((t) =>
				t.id === "default-cloudflare" ? { ...t, enabled: false } : t,
			),
		);
		answer();
		await waitFor(() => expect(sw.disabled).toBe(false));
		expect(sw.checked).toBe(false);
	});

	it("a refused switch goes back and says which check", async () => {
		api.connectivity.targets.update.mutate.mockRejectedValue(
			trpcError("Another target has that name", "CONFLICT"),
		);
		const user = await open();
		const sw = screen.getByRole("switch", {
			name: "Google 8.8.8.8 switched on",
		}) as HTMLInputElement;
		await user.click(sw);
		expect(
			await screen.findByText("Could not switch off the check Google 8.8.8.8"),
		).toBeTruthy();
		await waitFor(() => expect(sw.checked).toBe(true));
	});

	it("deleting asks first, keeps by default, and says what goes", async () => {
		const user = await open();
		const row = screen.getByText("NAS").closest("tr") as HTMLElement;
		await user.click(
			within(row).getByRole("button", { name: /more|actions/i }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
		expect(await screen.findByText("Delete NAS?")).toBeTruthy();
		expect(screen.getByText(/history is deleted/)).toBeTruthy();
		expect(screen.getByText(/can be put back/)).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Keep it" }));
		expect(api.connectivity.targets.remove.mutate).not.toHaveBeenCalled();

		await user.click(
			within(row).getByRole("button", { name: /more|actions/i }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Delete" }));
		await user.click(
			await screen.findByRole("button", { name: "Delete check" }),
		);
		await waitFor(() =>
			expect(api.connectivity.targets.remove.mutate).toHaveBeenCalledWith({
				id: "default-nas",
			}),
		);
	});

	it("the quorum can be changed, up to the number of internet checks that are on", async () => {
		const user = await open();
		const select = screen.getByLabelText(/at least this many internet checks/);
		expect(
			within(select)
				.getAllByRole("option")
				.map((o) => o.textContent),
		).toEqual(["1", "2", "3"]);
		await user.selectOptions(select, "3");
		await waitFor(() =>
			expect(api.connectivity.settings.set.mutate).toHaveBeenCalledWith({
				quorum: 3,
			}),
		);
	});

	it("a failed change shows the server's words", async () => {
		api.connectivity.targets.update.mutate.mockRejectedValue(
			trpcError("Another target has that name", "CONFLICT"),
		);
		const user = await open();
		await user.click(
			screen.getByRole("switch", { name: "Google 8.8.8.8 switched on" }),
		);
		expect(
			await screen.findByText("Another target has that name"),
		).toBeTruthy();
	});

	it("works at phone width", async () => {
		mockViewport(false);
		await open();
		expect(document.querySelector("table")).toBeNull();
		expect(screen.getAllByRole("switch").length).toBe(9);
	});

	it("has no accessibility violations", async () => {
		const { container } = renderConnectivity(<TargetEditor />);
		await screen.findByText("Cloudflare 1.1.1.1");
		expect((await axe(container)).violations).toEqual([]);
	});
});

describe("TargetDialog", () => {
	const openAdd = async () => {
		const user = await open();
		await user.click(screen.getByRole("button", { name: "Add a check" }));
		await screen.findByRole("dialog");
		return user;
	};

	it("says what is missing and does not call the server", async () => {
		const user = await openAdd();
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(await screen.findByText("Give it a name")).toBeTruthy();
		expect(
			screen.getByText("This is needed for this kind of target"),
		).toBeTruthy();
		expect(api.connectivity.targets.create.mutate).not.toHaveBeenCalled();
	});

	it("adds a TCP check, sending only the fields of that kind", async () => {
		const user = await openAdd();
		await user.type(screen.getByLabelText("Name"), "NAS web");
		await user.selectOptions(screen.getByLabelText("What to check"), "tcp");
		await user.type(
			screen.getByLabelText("Host name or IPv4 address"),
			"192.168.1.20",
		);
		await user.type(screen.getByLabelText("Port"), "443");
		await user.selectOptions(screen.getByLabelText("Counts toward"), "network");
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(api.connectivity.targets.create.mutate).toHaveBeenCalledWith({
				name: "NAS web",
				kind: "tcp",
				group: "network",
				host: "192.168.1.20",
				port: 443,
				url: null,
				expectStatus: null,
				query: null,
				builtin: null,
				intervalSec: 30,
				timeoutMs: 3000,
				threshold: 3,
				enabled: true,
			}),
		);
		await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
	});

	it("checks the web address in the browser first (https only, no password)", async () => {
		const user = await openAdd();
		await user.type(screen.getByLabelText("Name"), "Site");
		await user.selectOptions(screen.getByLabelText("What to check"), "https");
		await user.type(screen.getByLabelText("Web address"), "http://example.com");
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(
			await screen.findByText("Only https:// addresses can be checked"),
		).toBeTruthy();
		expect(api.connectivity.targets.create.mutate).not.toHaveBeenCalled();
	});

	it("an https check can name the one status that counts as up, and it is sent as a number", async () => {
		const user = await openAdd();
		await user.type(screen.getByLabelText("Name"), "Portal check");
		await user.selectOptions(screen.getByLabelText("What to check"), "https");
		await user.type(
			screen.getByLabelText("Web address"),
			"https://example.com/generate_204",
		);
		await user.type(screen.getByLabelText(/Expected status/), "204");
		await user.selectOptions(screen.getByLabelText("Counts toward"), "network");
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(api.connectivity.targets.create.mutate).toHaveBeenCalledWith(
				expect.objectContaining({
					kind: "https",
					url: "https://example.com/generate_204",
					expectStatus: 204,
				}),
			),
		);
	});

	it("a refusal of the server (a forbidden address) is shown in the dialog and nothing closes", async () => {
		api.connectivity.targets.create.mutate.mockRejectedValue(
			trpcError("That is a cloud metadata address", "INVALID"),
		);
		const user = await openAdd();
		await user.type(screen.getByLabelText("Name"), "Meta");
		await user.type(
			screen.getByLabelText("Host name or IPv4 address"),
			"169.254.169.254",
		);
		await user.click(screen.getByRole("button", { name: "Add" }));
		expect(
			await screen.findByText("That is a cloud metadata address"),
		).toBeTruthy();
		expect(screen.getByRole("dialog")).toBeTruthy();
	});

	it("Test shows what a probe said, and for a ping answered by TCP says so", async () => {
		api.connectivity.targets.test.mutate.mockResolvedValue({
			outcome: "ok",
			latencyMs: 12.4,
			via: "tcp",
			error: null,
			detail: null,
		});
		const user = await openAdd();
		await user.type(screen.getByLabelText("Name"), "Quad");
		await user.type(
			screen.getByLabelText("Host name or IPv4 address"),
			"9.9.9.9",
		);
		await user.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByText("Answered in 12 ms")).toBeTruthy();
		expect(screen.getByText(/Answered by a TCP connect/)).toBeTruthy();
		expect(api.connectivity.targets.create.mutate).not.toHaveBeenCalled();

		api.connectivity.targets.test.mutate.mockResolvedValue({
			outcome: "fail",
			latencyMs: null,
			via: null,
			error: "timeout",
			detail: "No answer in time",
		});
		await user.click(screen.getByRole("button", { name: "Test" }));
		expect(await screen.findByText("No answer")).toBeTruthy();
		expect(screen.getByText("No answer in time")).toBeTruthy();
	});

	it("a built-in check chooses its group itself", async () => {
		const user = await openAdd();
		await user.type(screen.getByLabelText("Name"), "Tailnet");
		await user.selectOptions(screen.getByLabelText("What to check"), "builtin");
		await user.selectOptions(screen.getByLabelText("Which one"), "tailscale");
		expect(screen.queryByLabelText("Counts toward")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Add" }));
		await waitFor(() =>
			expect(api.connectivity.targets.create.mutate).toHaveBeenCalledWith(
				expect.objectContaining({
					kind: "builtin",
					builtin: "tailscale",
					group: "service",
					host: null,
				}),
			),
		);
	});

	it("editing starts from the stored values and saves with the id", async () => {
		const user = await open();
		const row = screen.getByText("Google 8.8.8.8").closest("tr") as HTMLElement;
		await user.click(
			within(row).getByRole("button", { name: /more|actions/i }),
		);
		await user.click(await screen.findByRole("menuitem", { name: "Edit" }));
		const host = await screen.findByLabelText("Host name or IPv4 address");
		expect((host as HTMLInputElement).value).toBe("8.8.8.8");
		await user.clear(host);
		await user.type(host, "8.8.4.4");
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(api.connectivity.targets.update.mutate).toHaveBeenCalledWith({
				id: "default-google",
				target: expect.objectContaining({ host: "8.8.4.4" }),
			}),
		);
	});
});

import { riskDetail } from "@neo/shared";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { takePrefill } from "@/features/docker/wizard/prefill";
import { app } from "../fixtures";
import { type Api, makeApi, renderStore } from "../test-utils";
import { next, setupWizard, walk } from "./test-setup";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const deploy = vi.hoisted(() => ({
	state: "running",
	result: undefined as { result: string } | undefined,
}));
vi.mock("@/features/docker/JobLog", () => ({
	useJob: () => ({
		job: { state: deploy.state, steps: [], result: deploy.result },
		linkError: null,
	}),
	waitsForApproval: (job: { result?: { result: string } } | null) =>
		job?.result?.result === "needs-approval",
	JobLog: () => <div>the log</div>,
	isJobFailure: (job: { state: string }) => job.state === "failed",
}));

const INSTALL = "/store/install/coolify.gallery";
const CHECK = {
	ok: true,
	issues: [],
	services: [],
	variables: [],
	risks: [],
	riskKeys: [],
	compose: "services:\n  gallery:\n    image: nginx\n",
};

beforeEach(() => {
	Object.assign(api, makeApi());
	setupWizard(api);
	api.catalog.preview.mutate.mockResolvedValue(CHECK);
	api.catalog.install.mutate.mockResolvedValue({
		name: "gallery",
		jobId: "job-1",
		warnings: [],
	});
	deploy.state = "running";
	deploy.result = undefined;
});

const installButton = () =>
	screen.getByRole("button", { name: "Install Gallery" });

/** Renders the wizard, goes to the review and waits for the check. */
async function review() {
	renderStore(INSTALL);
	await walk(3);
	await screen.findByText("Compose file");
}

describe("the install wizard: review", () => {
	it("sends the settings left empty on purpose, to the check and to the install", async () => {
		setupWizard(api, {
			fields: [
				...app().fields,
				{
					key: "NOTE",
					label: "Note",
					type: "text",
					required: false,
					default: null,
					generator: null,
					emptyNeedsConfirm: true,
				},
			],
		});
		renderStore(INSTALL);
		await userEvent.click(await screen.findByLabelText("Leave Note empty"));
		await walk(3);
		await screen.findByText("Compose file");
		expect(api.catalog.preview.mutate).toHaveBeenCalledWith(
			expect.objectContaining({ confirmedEmpty: ["NOTE"] }),
		);
		await userEvent.click(
			screen.getByRole("button", { name: "Install Gallery" }),
		);
		expect(api.catalog.install.mutate).toHaveBeenCalledWith(
			expect.objectContaining({ confirmedEmpty: ["NOTE"] }),
		);
	});

	it("checks what would be installed and shows it", async () => {
		await review();
		expect(screen.getByText("4 of 4 · Review")).toBeTruthy();
		// Only the checked review can give a permission verdict.
		expect(screen.getAllByText("nothing extra")).toHaveLength(1);
		expect(api.catalog.preview.mutate).toHaveBeenCalledWith({
			key: "coolify.gallery",
			name: "gallery",
			values: expect.objectContaining({ ADMIN_EMAIL: "a@example.org" }),
			folders: expect.any(Array),
		});
		expect(api.catalog.install.mutate).not.toHaveBeenCalled();
	});

	it("lists the files the install writes into the project, with their sizes", async () => {
		api.catalog.get.query.mockResolvedValue({
			...app(),
			files: [
				{ path: "files/provisioning/datasources.yml", bytes: 120 },
				{ path: "data/db/config", bytes: 4 },
			],
		});
		await review();
		expect(screen.getByText("2 files written into the project")).toBeTruthy();
		expect(
			screen.getByText("files/provisioning/datasources.yml (120 bytes)"),
		).toBeTruthy();
		expect(screen.getByText("data/db/config (4 bytes)")).toBeTruthy();
	});

	it("shows no list of files for an app that writes none", async () => {
		await review();
		expect(screen.queryByText(/written into the project/)).toBeNull();
	});

	it("installs once, however often the button is pressed", async () => {
		api.catalog.install.mutate.mockReturnValue(new Promise(() => {}));
		await review();
		await userEvent.dblClick(installButton());
		await userEvent.click(installButton());
		expect(api.catalog.install.mutate).toHaveBeenCalledTimes(1);
		const sent = api.catalog.install.mutate.mock.calls[0]?.[0];
		expect(sent).toMatchObject({
			key: "coolify.gallery",
			name: "gallery",
			acknowledge: [],
		});
		expect(typeof sent.opId).toBe("string");
	});

	it("blocks Install until the extra permissions are confirmed", async () => {
		api.catalog.preview.mutate.mockResolvedValue({
			...CHECK,
			risks: ["docker_socket"],
			riskKeys: ["docker_socket|gallery|/var/run/docker.sock"],
		});
		await review();
		expect(installButton()).toHaveProperty("disabled", true);
		expect(screen.getByText("gallery: /var/run/docker.sock")).toBeTruthy();
		await userEvent.click(
			screen.getByRole("switch", {
				name: "I understand and want to give it this access",
			}),
		);
		expect(installButton()).toHaveProperty("disabled", false);
		await userEvent.click(installButton());
		await waitFor(() =>
			expect(api.catalog.install.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ acknowledge: ["docker_socket"] }),
			),
		);
	});

	it("names a path with how it is used, without the marks of the key", async () => {
		api.catalog.preview.mutate.mockResolvedValue({
			...CHECK,
			risks: ["bind_outside_roots"],
			riskKeys: [
				riskDetail("bind_outside_roots|gallery|/opt/photos", {
					level: "read",
				}),
			],
		});
		await review();
		expect(screen.getByText("gallery: /opt/photos (read only)")).toBeTruthy();
	});

	it("blocks Install while the check reports an error", async () => {
		api.catalog.preview.mutate.mockResolvedValue({
			...CHECK,
			ok: false,
			issues: [{ severity: "error", message: "Port 80 is taken." }],
		});
		await review();
		expect(screen.getByText("Port 80 is taken.")).toBeTruthy();
		expect(installButton()).toHaveProperty("disabled", true);
	});

	it("blocks Install when the check itself fails", async () => {
		api.catalog.preview.mutate.mockRejectedValue(new Error("Docker is down."));
		renderStore(INSTALL);
		await walk(3);
		await screen.findByText("Docker is down.");
		expect(installButton()).toHaveProperty("disabled", true);
	});

	it("shows why the server refused, and can be pressed again", async () => {
		api.catalog.install.mutate.mockRejectedValue(new Error("Name is taken."));
		await review();
		await userEvent.click(installButton());
		await screen.findByText("Name is taken.");
		await userEvent.click(installButton());
		await waitFor(() =>
			expect(api.catalog.install.mutate).toHaveBeenCalledTimes(2),
		);
	});

	it("follows the deploy job", async () => {
		await review();
		await userEvent.click(installButton());
		await screen.findByRole("heading", { name: "Installing…" });
		expect(screen.getByText("the log")).toBeTruthy();
	});

	it("says that the app is running, with a way to open it", async () => {
		deploy.state = "succeeded";
		await review();
		await userEvent.click(installButton());
		await screen.findByRole("heading", { name: "Gallery is running" });
		expect(screen.getByRole("button", { name: "Show in Docker" })).toBeTruthy();
	});

	it("leaves the log and the way to the stack when the deploy fails", async () => {
		deploy.state = "failed";
		await review();
		await userEvent.click(installButton());
		await screen.findByRole("heading", { name: "The install did not finish" });
		expect(screen.getByText("the log")).toBeTruthy();
		expect(screen.getByRole("button", { name: "Open the stack" })).toBeTruthy();
	});

	it("sends the version it showed with the ticks", async () => {
		api.catalog.preview.mutate.mockResolvedValue({
			...CHECK,
			version: "abc:1",
		});
		await review();
		await userEvent.click(installButton());
		await waitFor(() =>
			expect(api.catalog.install.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ version: "abc:1" }),
			),
		);
	});

	it("does not call an app running whose deploy waits for approval", async () => {
		deploy.state = "succeeded";
		deploy.result = { result: "needs-approval" };
		await review();
		await userEvent.click(installButton());
		await screen.findByRole("heading", { name: "Waiting for your approval" });
		expect(screen.queryByRole("heading", { name: /is running/ })).toBeNull();
		expect(screen.getByRole("button", { name: "Open the stack" })).toBeTruthy();
	});

	it.each([
		["running", "Installing…"],
		["succeeded", "Gallery is running"],
		["failed", "The install did not finish"],
	])("tells what did not work, the deploy %s", async (state, heading) => {
		const warning = "/srv/data/a could not be given to the app's user (1000).";
		api.catalog.install.mutate.mockResolvedValue({
			name: "gallery",
			jobId: "job-1",
			warnings: [warning],
		});
		deploy.state = state;
		await review();
		await userEvent.click(installButton());
		await screen.findByRole("heading", { name: heading });
		expect(screen.getByText(warning)).toBeTruthy();
	});

	it("hands the file to the stack editor instead", async () => {
		await review();
		await userEvent.click(screen.getByText("Compose file"));
		await userEvent.click(
			screen.getByRole("button", { name: "Open in the stack editor instead" }),
		);
		expect(takePrefill()).toMatchObject({
			name: "gallery",
			text: CHECK.compose,
		});
		expect(api.catalog.install.mutate).not.toHaveBeenCalled();
	});

	it("says that the source no longer maintains the template", async () => {
		api.catalog.get.query.mockResolvedValue(app({ unmaintained: true }));
		await review();
		expect(
			screen.getByText(/Coolify no longer maintains this template/),
		).toBeTruthy();
	});
});

describe("the install wizard: review of a desktop with no login of its own", () => {
	const WORD =
		"This desktop has no login of its own. Anyone who can open this address controls it.";
	const word = () => screen.getByRole("checkbox", { name: WORD });

	/** To the review with a home address whose sign-in is off, as far as the owner's word allows. */
	async function openDesktop() {
		setupWizard(api, { desktop: true });
		renderStore(INSTALL);
		await walk(2);
		await userEvent.click(
			await screen.findByRole("button", { name: "Add address" }),
		);
		await userEvent.click(
			screen.getByRole("switch", {
				name: "Ask for neod sign-in first, address 1",
			}),
		);
		await userEvent.click(word());
		await userEvent.click(next());
		await screen.findByText("Compose file");
	}

	it("keeps the word the owner gave and sends it with the install", async () => {
		await openDesktop();
		expect(word()).toHaveProperty("checked", true);
		await userEvent.click(installButton());
		await waitFor(() =>
			expect(api.catalog.install.mutate).toHaveBeenCalledWith(
				expect.objectContaining({ desktopAcknowledged: true }),
			),
		);
	});

	it("blocks Install when the word is taken back", async () => {
		await openDesktop();
		await userEvent.click(word());
		expect(installButton()).toHaveProperty("disabled", true);
		await userEvent.click(word());
		expect(installButton()).toHaveProperty("disabled", false);
	});

	it("shows nothing of it for a desktop behind the sign-in", async () => {
		setupWizard(api, { desktop: true });
		renderStore(INSTALL);
		await walk(2);
		await userEvent.click(
			await screen.findByRole("button", { name: "Add address" }),
		);
		await userEvent.click(next());
		await screen.findByText("Compose file");
		expect(screen.queryByRole("checkbox", { name: WORD })).toBeNull();
		expect(installButton()).toHaveProperty("disabled", false);
		await userEvent.click(installButton());
		await waitFor(() => expect(api.catalog.install.mutate).toHaveBeenCalled());
		expect(api.catalog.install.mutate.mock.calls[0]?.[0]).not.toHaveProperty(
			"desktopAcknowledged",
		);
	});
});

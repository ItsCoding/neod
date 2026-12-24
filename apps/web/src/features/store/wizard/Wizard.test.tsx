import { screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { takePrefill } from "@/features/docker/wizard/prefill";
import { keptApp } from "@/test/kept-app";
import { app, giteaChoices } from "../fixtures";
import { type Api, makeApi, renderStore } from "../test-utils";
import { next, setupWizard } from "./test-setup";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const INSTALL = "/store/install/coolify.gallery";
const emptyField = (key: string, label: string) => ({
	key,
	label,
	type: "text" as const,
	required: false,
	default: null,
	generator: null,
	emptyNeedsConfirm: true,
});

beforeEach(() => {
	Object.assign(api, makeApi());
	setupWizard(api);
});

describe("the install wizard: settings", () => {
	it("offers the imported choices and checks bounds before leaving Settings", async () => {
		const field = {
			type: "text" as const,
			required: true,
			default: null,
			generator: null,
		};
		setupWizard(api, {
			source: "runtipi",
			fields: [
				{
					...field,
					key: "MODE",
					label: "Mode",
					options: [{ label: "Owner", value: "owner" }],
				},
				{
					...field,
					key: "COUNT",
					label: "Count",
					format: "number",
					min: 1,
					max: 4,
				},
			],
		});
		renderStore(INSTALL);
		await userEvent.selectOptions(
			await screen.findByLabelText("Mode"),
			"owner",
		);
		const count = screen.getByLabelText("Count");
		await userEvent.type(count, "5");
		expect(next()).toHaveProperty("disabled", true);
		await userEvent.clear(count);
		await userEvent.type(count, "4");
		expect(next()).toHaveProperty("disabled", false);
	});
	it("asks what is required, offers the rest, and says what neod makes", async () => {
		renderStore(INSTALL);
		await screen.findByRole("heading", { name: "Make it yours" });
		expect(screen.getByText("1 of 4 · Settings")).toBeTruthy();
		expect(screen.getByLabelText("Name")).toHaveProperty("value", "gallery");
		expect(screen.getByText("More settings")).toBeTruthy();
		expect(screen.getByLabelText("Title")).toHaveProperty(
			"value",
			"My gallery",
		);
		expect(screen.getByText("made for you")).toBeTruthy();
	});

	it("asks about a setting the template leaves empty: a value, or Leave empty", async () => {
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
		await userEvent.type(
			await screen.findByLabelText("Admin email"),
			"a@example.org",
		);
		// asked in the open, not behind "More settings"
		const leave = screen.getByLabelText("Leave Note empty");
		expect(leave).toHaveProperty("checked", false);
		expect(next()).toHaveProperty("disabled", true);
		expect(screen.getByText(/Note is empty/)).toBeTruthy();
		await userEvent.click(leave);
		expect(next()).toHaveProperty("disabled", false);
		await userEvent.click(leave);
		expect(next()).toHaveProperty("disabled", true);
		// a value instead: the box is of no use any more
		await userEvent.type(screen.getByLabelText("Note"), "hi");
		expect(next()).toHaveProperty("disabled", false);
		expect(screen.getByLabelText("Leave Note empty")).toHaveProperty(
			"disabled",
			true,
		);
	});

	it("takes the tick back when a value is typed, so clearing it asks again", async () => {
		setupWizard(api, { fields: [...app().fields, emptyField("NOTE", "Note")] });
		renderStore(INSTALL);
		await userEvent.type(
			await screen.findByLabelText("Admin email"),
			"a@example.org",
		);
		await userEvent.click(screen.getByLabelText("Leave Note empty"));
		expect(next()).toHaveProperty("disabled", false);
		const note = screen.getByLabelText("Note");
		await userEvent.type(note, "x");
		await userEvent.clear(note);
		expect(screen.getByLabelText("Leave Note empty")).toHaveProperty(
			"checked",
			false,
		);
		expect(next()).toHaveProperty("disabled", true);
	});

	describe("Leave the rest empty", () => {
		const rest = () =>
			screen.queryByRole("button", { name: "Leave the rest empty" });

		it("is there only for two or more settings that wait", async () => {
			setupWizard(api, {
				fields: [...app().fields, emptyField("NOTE", "Note")],
			});
			renderStore(INSTALL);
			await screen.findByLabelText("Note");
			expect(rest()).toBeNull();
		});

		it("ticks every setting that waits, and leaves required ones and typed ones alone", async () => {
			setupWizard(api, {
				fields: [
					...app().fields,
					emptyField("A", "Aa"),
					emptyField("B", "Bb"),
					emptyField("C", "Cc"),
				],
			});
			renderStore(INSTALL);
			const email = await screen.findByLabelText("Admin email");
			await userEvent.type(screen.getByLabelText("Cc"), "typed");
			expect(rest()).toBeTruthy();
			await userEvent.click(screen.getByLabelText("Leave Aa empty"));
			// B waits alone now, so the button is gone; tick A back off to have two
			expect(rest()).toBeNull();
			await userEvent.click(screen.getByLabelText("Leave Aa empty"));
			expect(next()).toHaveProperty("disabled", true);
			await userEvent.click(rest() as HTMLElement);
			expect(screen.getByLabelText("Leave Aa empty")).toHaveProperty(
				"checked",
				true,
			);
			expect(screen.getByLabelText("Leave Bb empty")).toHaveProperty(
				"checked",
				true,
			);
			expect(screen.getByLabelText("Cc")).toHaveProperty("value", "typed");
			// the required field was not touched: Continue waits for it
			expect(next()).toHaveProperty("disabled", true);
			await userEvent.type(email, "a@example.org");
			expect(next()).toHaveProperty("disabled", false);
			expect(rest()).toBeNull();
		});
	});

	it("never offers Leave empty for a field that is required", async () => {
		setupWizard(api, {
			fields: [
				...app().fields,
				{
					key: "NOTE",
					label: "Note",
					type: "text",
					required: true,
					default: null,
					generator: null,
					emptyNeedsConfirm: true,
				},
			],
		});
		renderStore(INSTALL);
		await screen.findByLabelText("Note");
		expect(screen.queryByLabelText(/^Leave .* empty$/)).toBeNull();
	});

	it("blocks Continue until the required field is filled", async () => {
		renderStore(INSTALL);
		const email = await screen.findByLabelText("Admin email");
		expect(next()).toHaveProperty("disabled", true);
		expect(screen.getByText("Admin email is needed")).toBeTruthy();
		await userEvent.type(email, "a@example.org");
		expect(next()).toHaveProperty("disabled", false);
		await userEvent.click(next());
		await screen.findByRole("heading", { name: "Where your files live" });
	});

	it("refuses a name that is taken", async () => {
		renderStore(INSTALL);
		const name = await screen.findByLabelText("Name");
		await userEvent.clear(name);
		await userEvent.type(name, "taken");
		expect(
			screen.getAllByText("A stack named taken already exists"),
		).not.toEqual([]);
		expect(next()).toHaveProperty("disabled", true);
	});

	it("sends a manual app to the stack editor", async () => {
		setupWizard(api, {
			level: "manual",
			manualReason: "It builds from files.",
		});
		renderStore(INSTALL);
		await screen.findByRole("heading", {
			name: "This one you finish yourself",
		});
		await userEvent.click(
			screen.getByRole("button", { name: "Open in stack editor" }),
		);
		expect(takePrefill()).toEqual({
			name: "gallery",
			text: expect.stringContaining("services:"),
			note: "It builds from files.",
		});
	});
});
it("labels the blueprint with the chosen setup when the app has more than one", async () => {
	setupWizard(api, {
		key: "coolify.gitea-with-postgresql",
		name: "Gitea",
		choices: giteaChoices,
	});
	renderStore("/store/install/coolify.gitea-with-postgresql");
	await screen.findByRole("heading", { name: "Make it yours" });
	expect(screen.getByText("PostgreSQL · from Coolify")).toBeTruthy();
});

it("labels the blueprint with the selected source and reserves permission decisions for review", async () => {
	setupWizard(api, { source: "casaos", key: "casaos.gallery" });
	renderStore("/store/install/casaos.gallery");
	await screen.findByRole("heading", { name: "Make it yours" });
	expect(screen.getByText("from CasaOS")).toBeTruthy();
	expect(screen.queryByText("nothing extra")).toBeNull();
});

describe("the install wizard on a phone", () => {
	it("keeps its app mounted once something is typed", async () => {
		const user = userEvent.setup();
		const { Kept, held } = keptApp();
		renderStore(INSTALL, { wrapper: Kept });
		const email = await screen.findByLabelText("Admin email");
		expect(held()).toBe(false);
		await user.type(email, "a@example.org");
		expect(held()).toBe(true);
		// typed and erased again: there is nothing left to lose
		await user.clear(email);
		expect(held()).toBe(false);
	});
});

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { mockViewport } from "@/test/media";
import { type Api, makeApi, renderStore } from "../test-utils";
import { next, setupWizard, walk } from "./test-setup";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

beforeEach(() => {
	mockViewport(true);
	Object.assign(api, makeApi());
	setupWizard(api);
	api.stacks.paths.browse.query.mockResolvedValue([
		{ name: "photos", dir: true, sizeBytes: null, composeFile: null },
		{ name: "readme.txt", dir: false, sizeBytes: 3, composeFile: null },
	]);
	api.catalog.makeFolder.mutate.mockResolvedValue({ path: "/srv/new" });
});

async function open() {
	renderStore("/store/install/coolify.gallery");
	await walk(1);
	return screen.findByRole("group", { name: "Photos" });
}
const folder = () => screen.getByLabelText("Folder of Photos");

describe("the install wizard: storage", () => {
	it("offers a folder on the local disk for the owner's files", async () => {
		await open();
		expect(screen.getByLabelText("Location of Photos")).toHaveProperty(
			"value",
			"local",
		);
		expect(folder()).toHaveProperty("value", "gallery/gallery-photos");
		expect(screen.getByRole("heading", { name: "App data" })).toBeTruthy();
		// the app's own data is not asked about
		expect(screen.queryByRole("group", { name: "Db" })).toBeNull();
	});

	it("clears the folder when the location changes, and refuses a way out", async () => {
		await open();
		await userEvent.selectOptions(
			screen.getByLabelText("Location of Photos"),
			"nas:media",
		);
		expect(folder()).toHaveProperty("value", "");
		expect(next()).toHaveProperty("disabled", true);
		for (const bad of ["..", "/etc", "a/../../etc"]) {
			await userEvent.clear(folder());
			await userEvent.type(folder(), bad);
			expect(next(), bad).toHaveProperty("disabled", true);
		}
		await userEvent.clear(folder());
		await userEvent.type(folder(), "photos/2026");
		expect(next()).toHaveProperty("disabled", false);
		expect(screen.getByText("/mnt/neo/media/photos/2026")).toBeTruthy();
	});

	it("turns an app volume into a folder and back", async () => {
		await open();
		await userEvent.click(
			screen.getByRole("button", { name: "Use a folder instead" }),
		);
		const db = screen.getByRole("group", { name: "Db" });
		expect(screen.getByLabelText("Folder of Db")).toHaveProperty(
			"value",
			"gallery/gallery-db",
		);
		await userEvent.click(
			within(db).getByRole("button", { name: "Keep it in a volume" }),
		);
		expect(screen.queryByRole("group", { name: "Db" })).toBeNull();
	});

	it("browses inside the location only, and makes a new folder", async () => {
		await open();
		await userEvent.selectOptions(
			screen.getByLabelText("Location of Photos"),
			"nas:media",
		);
		await userEvent.click(screen.getByRole("button", { name: "Browse" }));
		const sheet = await screen.findByRole("dialog");
		await within(sheet).findByRole("button", { name: "photos" });
		expect(api.stacks.paths.browse.query).toHaveBeenLastCalledWith({
			dir: "/mnt/neo/media",
		});
		// the location itself is the top: it cannot be used, and the crumbs go no higher
		expect(
			within(sheet).getByRole("button", { name: "Use this folder" }),
		).toHaveProperty("disabled", true);
		const crumbs = within(sheet).getByRole("navigation", {
			name: "Folder path",
		});
		expect(within(crumbs).getAllByRole("button")).toHaveLength(1);
		// a file is a row with nothing to press
		expect(within(sheet).getByText("readme.txt").closest("button")).toBeNull();

		await userEvent.click(
			within(sheet).getByRole("button", { name: "photos" }),
		);
		await userEvent.type(within(sheet).getByLabelText("New folder"), "gallery");
		await userEvent.click(
			within(sheet).getByRole("button", { name: "Create" }),
		);
		expect(api.catalog.makeFolder.mutate).toHaveBeenCalledWith({
			location: "nas:media",
			rel: "photos/gallery",
		});
		await waitFor(() =>
			expect(within(crumbs).getAllByRole("button")).toHaveLength(3),
		);
		await userEvent.click(
			within(sheet).getByRole("button", { name: "Use this folder" }),
		);
		expect(folder()).toHaveProperty("value", "photos/gallery");
	});
});

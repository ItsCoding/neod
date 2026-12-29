import type { AuditEntryView, BoxView } from "@neo/shared";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import { confirmRequiredError } from "@/test/errors";
import { mockViewport } from "@/test/media";
import { draw, local, second } from "../power/fixtures";
import { AuditCard } from "./AuditCard";

const access = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/features/access/useAccess", () => ({
	useAccess: () => access.value,
}));
const saved = vi.hoisted(() => ({ downloadText: vi.fn() }));
vi.mock("@/lib/download", () => saved);
const api = vi.hoisted(() => ({
	auth: { confirm: { mutate: vi.fn() } },
	totp: { status: { query: vi.fn() } },
	features: { list: { query: vi.fn() } },
	boxes: { list: { query: vi.fn() }, watch: { subscribe: vi.fn() } },
	ops: {
		audit: {
			list: { query: vi.fn() },
			count: { query: vi.fn() },
			export: { mutate: vi.fn() },
			retention: { get: { query: vi.fn() }, set: { mutate: vi.fn() } },
		},
	},
}));
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const { audit } = api.ops;
const user = userEvent.setup();
let boxes: BoxView[];

const entry = (more: Partial<AuditEntryView> = {}): AuditEntryView => ({
	id: 9,
	at: Date.now() - 60_000,
	category: "signin",
	hidden: false,
	who: "owner",
	name: null,
	action: "login.success",
	target: "user",
	ip: "192.168.1.31",
	network: "lan",
	box: null,
	failed: false,
	detail: '{"method":"password"}',
	...more,
});

beforeEach(() => {
	vi.resetAllMocks();
	mockViewport(true);
	access.value = null;
	boxes = [local];
	api.auth.confirm.mutate.mockResolvedValue({ ok: true });
	api.totp.status.query.mockResolvedValue({ enabled: false });
	api.features.list.query.mockResolvedValue([]);
	api.boxes.list.query.mockImplementation(async () => boxes);
	audit.list.query.mockResolvedValue({ entries: [entry()], more: false });
	audit.count.query.mockResolvedValue({ count: 1, more: false });
	audit.retention.get.query.mockResolvedValue({
		days: 365,
		from: null,
		due: 0,
	});
	audit.retention.set.mutate.mockImplementation(async (input) => ({
		...input,
		from: null,
		due: 0,
	}));
});

const open = () => draw("/", () => <AuditCard />);
const list = () => screen.findByRole("list", { name: "Who did what" });
const asked = () => audit.list.query.mock.calls.at(-1)?.[0];

describe("who did what", () => {
	it("says it in words, with who, about what and from where", async () => {
		const { container } = open();
		const row = within(await list()).getByRole("button");
		for (const text of ["Signed in", "You", "192.168.1.31 · home network"])
			expect(within(row).getByText(text)).toBeTruthy();
		expect(await screen.findByText("1 entry, newest first")).toBeTruthy();
		// the last 7 days
		const { since } = asked().filter;
		expect(Math.round((Date.now() - since) / 86_400_000)).toBe(7);
		expect((await axe(container)).violations).toEqual([]);
	});

	it("shows an action without words by its name, and marks what failed", async () => {
		audit.list.query.mockResolvedValue({
			entries: [
				entry({
					action: "memory.topic.merge",
					failed: true,
					who: "token",
					name: "backup",
				}),
			],
			more: false,
		});
		open();
		const row = within(await list()).getByRole("button");
		expect(within(row).getByText("memory.topic.merge")).toBeTruthy();
		expect(within(row).getByText("API token backup")).toBeTruthy();
		expect(within(row).getByText("Failed or refused")).toBeTruthy();
	});

	it("opens an entry with all its fields", async () => {
		open();
		const row = within(await list()).getByRole("button");
		await user.click(row);
		expect(row.getAttribute("aria-expanded")).toBe("true");
		expect(screen.getByText("login.success")).toBeTruthy();
		expect(screen.getByText(/"method": "password"/)).toBeTruthy();
	});

	it("tells of an app that is not shown here only when, and in what", async () => {
		audit.list.query.mockResolvedValue({
			entries: [
				entry({
					hidden: true,
					category: "machines",
					who: null,
					action: null,
					target: null,
					ip: null,
					network: null,
					detail: null,
				}),
			],
			more: false,
		});
		open();
		const all = within(await list());
		expect(all.getByText("Machines and consoles")).toBeTruthy();
		expect(all.queryByRole("button")).toBeNull();
	});

	it("goes on with the entries before the last one", async () => {
		audit.list.query
			.mockResolvedValueOnce({ entries: [entry({ id: 40 })], more: true })
			.mockResolvedValueOnce({ entries: [entry({ id: 12 })], more: false });
		open();
		await user.click(
			await screen.findByRole("button", { name: "Show older entries" }),
		);
		await screen.findByText("That is all of it.");
		expect(asked().beforeId).toBe(40);
		expect(within(await list()).getAllByRole("button")).toHaveLength(2);
	});

	it("filters by time, kind, who, failures and a word", async () => {
		open();
		await list();
		await user.selectOptions(screen.getByLabelText("Time"), "all");
		await user.selectOptions(screen.getByLabelText("Who"), "assistant");
		await user.click(screen.getByRole("button", { name: "Backups" }));
		await user.click(screen.getByRole("button", { name: "Boxes" }));
		await user.click(
			screen.getByRole("switch", { name: "Only what failed or was refused" }),
		);
		await user.type(screen.getByLabelText("Search"), "demo{Enter}");
		await waitFor(() =>
			expect(asked().filter).toEqual({
				who: "assistant",
				categories: ["backups", "boxes"],
				failures: true,
				search: "demo",
			}),
		);
		expect(audit.count.query.mock.calls.at(-1)?.[0].filter).toEqual(
			asked().filter,
		);
	});

	it("asks for a box only where there is a second one, and names it in the rows", async () => {
		boxes = [local, second];
		audit.list.query.mockResolvedValue({
			entries: [entry({ action: "box.reboot", box: second.id, target: "x" })],
			more: false,
		});
		open();
		await user.selectOptions(
			await screen.findByLabelText("About which box"),
			second.id,
		);
		await waitFor(() => expect(asked().filter.box).toBe(second.id));
		expect(within(await list()).getByText("x · on box-2")).toBeTruthy();
	});

	it("offers to clear the filters where nothing matches", async () => {
		audit.list.query.mockResolvedValue({ entries: [], more: false });
		open();
		await user.click(
			await screen.findByRole("button", { name: "Clear the filters" }),
		);
		await waitFor(() => expect(asked().filter).toEqual({}));
	});

	it("says why it could not be read", async () => {
		audit.list.query.mockRejectedValue(new Error("No answer"));
		open();
		expect(await screen.findByText("No answer")).toBeTruthy();
	});

	it("is not there on a network that may only look", async () => {
		access.value = { network: "internet", levels: { settings: "view" } };
		open();
		expect(await screen.findByText(/^Not available from here\./)).toBeTruthy();
		expect(audit.list.query).not.toHaveBeenCalled();
	});
});

describe("a copy", () => {
	it("is of the filter on the page, in the form chosen, and says what is not in it", async () => {
		audit.export.mutate.mockResolvedValue({
			filename: "neo-audit.jsonl",
			text: "{}",
			rows: 2,
			more: true,
			left: 3,
		});
		open();
		await list();
		await user.click(screen.getByRole("button", { name: "Save a copy…" }));
		await user.click(await screen.findByRole("radio", { name: /JSON lines/ }));
		await user.click(screen.getByRole("button", { name: "Save" }));
		await waitFor(() =>
			expect(saved.downloadText).toHaveBeenCalledWith(
				"neo-audit.jsonl",
				"{}",
				"application/x-ndjson",
			),
		);
		expect(audit.export.mutate).toHaveBeenCalledWith({
			filter: asked().filter,
			format: "jsonl",
		});
		expect(
			await screen.findByText(/Older entries did not fit in\. 3 of apps/),
		).toBeTruthy();
	});

	it("that was refused says so and saves nothing", async () => {
		audit.export.mutate.mockRejectedValue(new Error("Not now"));
		open();
		await list();
		await user.click(screen.getByRole("button", { name: "Save a copy…" }));
		await user.click(await screen.findByRole("button", { name: "Save" }));
		expect(await screen.findByText("Not now")).toBeTruthy();
		expect(saved.downloadText).not.toHaveBeenCalled();
	});
});

describe("how long entries are kept", () => {
	const kept = () => screen.findByLabelText("Entries are kept for");

	it("says from when on what is deleted, as long as that is ahead", async () => {
		const from = Date.UTC(2027, 0, 5, 12);
		audit.retention.get.query.mockResolvedValue({ days: 365, from, due: 1234 });
		audit.retention.set.mutate.mockResolvedValue({ days: 730, from, due: 0 });
		open();
		expect(
			await screen.findByText(
				"From Jan 5, 2027 on, neod deletes what is older: 1,234 entries at first. To keep them, choose a longer time before that.",
			),
		).toBeTruthy();
		await user.selectOptions(await kept(), "730");
		expect(
			await screen.findByText(
				"From Jan 5, 2027 on, neod deletes what is older.",
			),
		).toBeTruthy();
	});

	it("says nothing of it once that has been", async () => {
		open();
		await kept();
		expect(screen.queryByText(/neod deletes what is older/)).toBeNull();
	});

	it("longer is saved at once", async () => {
		open();
		await user.selectOptions(await kept(), "730");
		await waitFor(() =>
			expect(audit.retention.set.mutate).toHaveBeenCalledWith({ days: 730 }),
		);
	});

	it("shorter says what is deleted, and takes the password", async () => {
		audit.retention.set.mutate
			.mockRejectedValueOnce(confirmRequiredError())
			.mockResolvedValue({ days: 90, from: null, due: 0 });
		open();
		await user.selectOptions(await kept(), "90");
		const dialog = await screen.findByRole("dialog", {
			name: "Keep entries for only 90 days?",
		});
		expect(audit.retention.set.mutate).not.toHaveBeenCalled();
		await user.click(within(dialog).getByRole("button", { name: "Keep less" }));
		await user.type(await screen.findByLabelText(/password/i), "correct horse");
		await user.keyboard("{Enter}");
		expect(
			await screen.findByText("Entries are kept for 90 days"),
		).toBeTruthy();
		expect(((await kept()) as HTMLSelectElement).value).toBe("90");
	});

	it("shorter that is not confirmed changes nothing", async () => {
		open();
		await user.selectOptions(await kept(), "90");
		await user.click(await screen.findByRole("button", { name: "Cancel" }));
		expect(audit.retention.set.mutate).not.toHaveBeenCalled();
		expect(((await kept()) as HTMLSelectElement).value).toBe("365");
	});
});

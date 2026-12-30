import type { AttentionItem } from "@neo/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { axe } from "vitest-axe";
import { AttentionList } from "./AttentionList";

vi.mock("@/lib/trpc", () => ({
	trpcClient: {
		machines: {
			moveSettlePlan: {
				query: async () => ({
					name: "mv-1",
					facts: ["box 2: mv-1 is defined here (stopped)."],
					choices: [
						{
							id: "keep-copy",
							label: "Settle this move",
							will: "The copy on box 2 is the machine.",
						},
					],
					warning: null,
					refused: null,
					seen: "0123456789abcdef",
					away: [],
				}),
			},
			moveSettle: { mutate: async () => ({ message: "Settled for good." }) },
		},
	},
}));
vi.mock("@/features/auth/ConfirmDialog", () => ({
	useRetryAfterConfirm: () => (run: () => Promise<unknown>) => run(),
}));

// The dialog itself is tested with Settings > Updates; here only that the button opens it.
vi.mock("@/lib/host", () => ({
	panelName: () => "neo-host",
	useHostInfo: () => ({ data: { hostname: "neo-host" } }),
}));
vi.mock("@/features/settings/power/PowerDialog", () => ({
	PowerDialog: ({ onClose }: { onClose: () => void }) => (
		<div role="dialog" aria-label="Restart?">
			<button type="button" onClick={onClose}>
				Close dialog
			</button>
		</div>
	),
}));

// Links are plain anchors here: the router is not part of this test.
vi.mock("@/components/shell/nav", () => ({
	NavLink: ({ href, ...props }: { href: string }) => (
		<a href={href} {...props} />
	),
}));

const error: AttentionItem = {
	id: "pool-below-reserve",
	level: "error",
	title: "Pool below reserve",
	detail: "The pool has 4 GB free; 40 GB are kept free.",
	href: "/machines",
};
const warn: AttentionItem = {
	id: "crashed:web",
	level: "warn",
	title: "web crashed",
	detail: "The guest stopped by itself.",
	href: "/machines/web",
};
const many = (n: number): AttentionItem[] =>
	Array.from({ length: n }, (_, i) => ({
		...warn,
		id: `crashed:vm${i}`,
		title: `vm${i} crashed`,
		href: `/machines/vm${i}`,
	}));

describe("AttentionList", () => {
	it("lists every item with its detail and a link", () => {
		render(<AttentionList items={[error, warn]} />);
		expect(screen.getByRole("list", { name: "Open items" })).toBeTruthy();
		expect(screen.getByText("Pool below reserve")).toBeTruthy();
		expect(screen.getByText(warn.detail)).toBeTruthy();
		const links = screen.getAllByRole("link", { name: /Open/ });
		expect(links.map((l) => l.getAttribute("href"))).toEqual([
			"/machines",
			"/machines/web",
		]);
	});

	/** Rows of 33 px in a list 100 px high: three of them are in sight. */
	function measured() {
		const sizes = {
			clientHeight: () => 100,
			scrollHeight: function (this: HTMLElement) {
				return this.children.length * 33;
			},
			offsetHeight: () => 33,
			offsetTop: function (this: HTMLElement) {
				return [...(this.parentElement?.children ?? [])].indexOf(this) * 33;
			},
		};
		for (const [name, get] of Object.entries(sizes)) {
			const spy = vi.spyOn(HTMLElement.prototype, name as never, "get");
			spy.mockImplementation(get as never);
		}
		onTestFinished(() => void vi.restoreAllMocks());
	}

	it("lists every item and says how many are out of sight below and above", async () => {
		measured();
		const scrolled: number[] = [];
		// a browser stops at the end and says that it scrolled
		HTMLElement.prototype.scrollTo = function (this: HTMLElement, to: never) {
			const { top } = to as { top: number };
			scrolled.push(top);
			this.scrollTop = Math.min(top, this.scrollHeight - this.clientHeight);
			fireEvent.scroll(this);
		} as never;
		onTestFinished(() => {
			delete (HTMLElement.prototype as { scrollTo?: unknown }).scrollTo;
		});
		const user = userEvent.setup();
		render(<AttentionList items={many(7)} />);
		expect(screen.getAllByRole("listitem")).toHaveLength(7);
		expect(screen.queryByRole("button", { name: /above/ })).toBeNull();
		await user.click(screen.getByRole("button", { name: "4 more" }));
		// one page down: what was passed is counted too
		expect(screen.getByRole("button", { name: "3 above" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "1 more" }));
		expect(screen.queryByRole("button", { name: /more/ })).toBeNull();
		await user.click(screen.getByRole("button", { name: "4 above" }));
		expect(screen.getByRole("button", { name: "4 more" })).toBeTruthy();
		expect(scrolled).toEqual([100, 200, 0]);
	});

	it("has no more button while everything fits", () => {
		measured();
		render(<AttentionList items={many(3)} />);
		expect(screen.queryByRole("button", { name: /more/ })).toBeNull();
	});

	// The server names a stack's page `/stacks/<name>`; the page of a stack is `/docker/<name>`. Each kind opens where its words point.
	it("a screen reader hears each item: the title is a heading, the detail is text, and Open says which item it opens", () => {
		render(<AttentionList items={[error, warn]} />);
		for (const item of [error, warn]) {
			expect(
				screen.getByRole("heading", { level: 2, name: item.title }),
			).toBeTruthy();
			const link = screen.getByRole("link", { name: `Open ${item.title}` });
			expect(link.getAttribute("href")).toBe(item.href);
			// nothing that holds the words is hidden from assistive technology
			expect(screen.getByText(item.detail).closest("[aria-hidden]")).toBeNull();
			expect(screen.getByText(item.title).closest("[aria-hidden]")).toBeNull();
		}
		// the stretched row link is out of the way of the keyboard and of screen readers
		expect(screen.getAllByRole("link")).toHaveLength(2);
	});

	it.each([
		["stack-crashloop:tracker", "/stacks/tracker", "/docker/tracker/logs"],
		["stack-deploy-failed:blog", "/stacks/blog", "/docker/blog/deployments"],
		["stack-needs-approval:immich", "/stacks/immich", "/docker/immich"],
		["stack-waiting-nas:media", "/stacks/media", "/docker/media/storage"],
		["stack-nas-stalled:media", "/stacks/media", "/docker/media/storage"],
		// the server now names these pages itself; they pass through
		["stack-crashloop:tracker", "/docker/tracker/logs", "/docker/tracker/logs"],
		[
			"stack-waiting-nas:media",
			"/docker/media/storage",
			"/docker/media/storage",
		],
		["assistant-needs-you:c1", "/assistant/c1", "/assistant/c1"],
		["pool-below-reserve", "/machines", "/machines"],
		["crashed:my%20vm", "/machines/my%20vm", "/machines/my%20vm"],
	])("the item %s opens %s as %s, on the row and on Open", (id, from, to) => {
		const item: AttentionItem = {
			id,
			level: "error",
			title: "Something",
			detail: "Something happened.",
			href: from,
		};
		const { container } = render(<AttentionList items={[item]} />);
		expect(
			screen.getByRole("link", { name: /Open/ }).getAttribute("href"),
		).toBe(to);
		// the whole row opens it too (a mouse; the keyboard and screen readers have the Open link)
		expect(container.querySelector("a.hm-at-hit")?.getAttribute("href")).toBe(
			to,
		);
	});

	it("an item that waits for a reboot has a Restart button that opens the confirmation, and no other item has one", async () => {
		const user = userEvent.setup();
		const reboot: AttentionItem = {
			id: "autoupdate-reboot:h1",
			level: "warn",
			title: "Reboot waiting — you will need to unlock after it",
			detail: "Updates were installed that take effect after a reboot.",
			href: "/maintenance/auto-update/h1",
			action: "reboot",
		};
		render(<AttentionList items={[warn, reboot]} />);
		expect(screen.getAllByRole("button", { name: "Restart…" })).toHaveLength(1);
		expect(screen.queryByRole("dialog")).toBeNull();
		await user.click(screen.getByRole("button", { name: "Restart…" }));
		expect(screen.getByRole("dialog", { name: "Restart?" })).toBeTruthy();
		await user.click(screen.getByRole("button", { name: "Close dialog" }));
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("the Restart button sits in the row of its item, next to Open", () => {
		const reboot: AttentionItem = {
			...warn,
			id: "autoupdate-reboot:h1",
			title: "Reboot waiting",
			action: "reboot",
		};
		render(<AttentionList items={[error, reboot]} />);
		const rows = screen.getAllByRole("listitem");
		expect(within(rows[0] as HTMLElement).queryByRole("button")).toBeNull();
		const row = rows[1] as HTMLElement;
		expect(within(row).getByRole("button", { name: "Restart…" })).toBeTruthy();
		expect(within(row).getByRole("link", { name: /Open/ })).toBeTruthy();
	});

	const stuck: AttentionItem = {
		id: "machine-move:11111111-2222-4333-8444-555555555555",
		level: "warn",
		title: "The move of mv-1 is not finished",
		detail: "A box is away.",
		href: "/machines",
		action: "settle-move",
	};

	it("a move that cannot finish by itself is the server's text, Open, and the button that settles it", () => {
		render(<AttentionList items={[stuck]} />);
		expect(screen.getByText("The move of mv-1 is not finished")).toBeTruthy();
		expect(screen.getByText("A box is away.")).toBeTruthy();
		expect(screen.getByRole("link", { name: /Open/ })).toBeTruthy();
		const button = screen.getByRole("button", { name: "Settle this move…" });
		expect(button.className).not.toMatch(/danger/);
	});

	it("a notice without the action has no such button", () => {
		render(<AttentionList items={[{ ...stuck, action: undefined }]} />);
		expect(screen.queryByRole("button")).toBeNull();
	});

	it("the dialog stays and says what was done, although settling takes the notice away", async () => {
		const user = userEvent.setup();
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const list = (items: AttentionItem[]) => (
			<QueryClientProvider client={client}>
				<AttentionList items={items} />
			</QueryClientProvider>
		);
		const view = render(list([stuck]));
		await user.click(screen.getByRole("button", { name: "Settle this move…" }));
		await screen.findByText("The copy on box 2 is the machine.");
		await user.click(screen.getByRole("button", { name: "Settle this move" }));
		expect(await screen.findByText("Settled for good.")).toBeTruthy();
		view.rerender(list([]));
		expect(screen.getByText("Settled for good.")).toBeTruthy();
		// (the last one is the footer's; the first is the dialog's cross)
		const close = screen.getAllByRole("button", { name: "Close" });
		await user.click(close[close.length - 1] as HTMLElement);
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("an item without a link has no Open button", () => {
		render(<AttentionList items={[{ ...error, href: null }]} />);
		expect(screen.queryByRole("link", { name: /Open/ })).toBeNull();
	});

	it("renders only what it is given for an empty list", () => {
		const { container } = render(<AttentionList items={[]} />);
		expect(container.innerHTML).toBe("");
		render(<AttentionList items={[]} empty={<p>All quiet</p>} />);
		expect(screen.getByText("All quiet")).toBeTruthy();
		expect(screen.queryByRole("list")).toBeNull();
	});

	it("has no accessibility violations", async () => {
		const { container } = render(<AttentionList items={[error, ...many(4)]} />);
		const results = await axe(container);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});
});

// A text can carry the commands of a way out, and "do not delete it": the one line of a row cuts both
describe("AttentionList with a text that does not fit", () => {
	const SUDO = "sudo virsh -c qemu:///system";
	const commit = `${SUDO} blockcommit web vda --shallow --active --pivot --wait`;
	const forget = `${SUDO} snapshot-delete web NAME --metadata`;
	const commands: AttentionItem = {
		...warn,
		id: "vm-backup-merge-pending:web",
		title: "neod could not merge the backup layer of web",
		detail: `A file of your own sits on a backup layer. Merge it with "${commit}", then drop the snapshot with "${forget}". neod then merges its layer`,
	};
	const kept: AttentionItem = {
		...warn,
		id: "vm-backup-layer-kept:x",
		detail: "The file holds what was written. Do not delete it.",
	};
	const details = () => screen.queryByRole("button", { name: /^Details of/ });
	/** jsdom lays nothing out: the line says it is wider, or taller, than its room. */
	const cut = (side: "scrollWidth" | "scrollHeight") =>
		vi.spyOn(Element.prototype, side, "get").mockReturnValue(500);
	afterEach(() => vi.restoreAllMocks());

	it("leaves an item that fits as it was: no button", () => {
		render(<AttentionList items={[error, warn, kept]} />);
		expect(screen.queryByRole("button")).toBeNull();
	});

	// a wide window cuts the line with an ellipsis, a narrow one after its first line
	it.each(["scrollWidth", "scrollHeight"] as const)(
		"opens a cut item in place (%s)",
		async (side) => {
			cut(side);
			const user = userEvent.setup();
			const { container } = render(<AttentionList items={[kept]} />);
			const button = details() as HTMLElement;
			expect(button.getAttribute("aria-expanded")).toBe("false");
			button.focus();
			await user.keyboard("{Enter}");
			expect(button.getAttribute("aria-expanded")).toBe("true");
			const text = document.getElementById(
				button.getAttribute("aria-controls") as string,
			);
			expect(text?.textContent).toBe(kept.detail);
			expect(container.querySelector(".hm-at.is-open")).not.toBeNull();
			// the link over the row would take every click meant for the text
			expect(container.querySelector(".hm-at-hit")).toBeNull();
			expect(screen.getByRole("link", { name: /Open/ })).toBeTruthy();
			await user.click(button);
			expect(button.getAttribute("aria-expanded")).toBe("false");
			expect(container.querySelector(".hm-at-hit")).not.toBeNull();
		},
	);

	it("puts each command on a line of its own, and copies it without the prose", async () => {
		const user = userEvent.setup();
		const { container } = render(<AttentionList items={[commands]} />);
		await user.click(details() as HTMLElement);
		expect(
			[...container.querySelectorAll("code")].map((c) => c.textContent),
		).toEqual([commit, forget]);
		expect(
			[...container.querySelectorAll(".hm-am > span:not(.hm-cmd)")].map(
				(s) => s.textContent,
			),
		).toEqual([
			"A file of your own sits on a backup layer. Merge it with ",
			"then drop the snapshot with ",
			"neod then merges its layer",
		]);
		await user.click(screen.getByRole("button", { name: `Copy ${forget}` }));
		expect(await navigator.clipboard.readText()).toBe(forget);
		// the button's name stays, so the copy is said aloud beside it
		expect(screen.getAllByRole("status").map((s) => s.textContent)).toContain(
			"Copied",
		);
		const results = await axe(container);
		expect(results.violations.map((v) => v.id)).toEqual([]);
	});

	it("selects the command where the page has no clipboard (plain http)", async () => {
		const user = userEvent.setup();
		render(<AttentionList items={[commands]} />);
		await user.click(details() as HTMLElement);
		vi.spyOn(navigator, "clipboard", "get").mockReturnValue(
			undefined as unknown as Clipboard,
		);
		await user.click(screen.getByRole("button", { name: `Copy ${commit}` }));
		expect(window.getSelection()?.toString()).toBe(commit);
	});
});

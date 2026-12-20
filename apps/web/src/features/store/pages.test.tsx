import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parentHref } from "@/features/native/nav-model";
import {
	catalogList,
	details,
	giteaChoices,
	NOW,
	readme,
	sourceTiles,
	summary,
} from "./fixtures";
import { REFRESH_POLL_MS, refreshPoll } from "./queries";
import { type Api, makeApi, renderStore } from "./test-utils";

const api = vi.hoisted(() => ({}) as Api);
vi.mock("@/lib/trpc", () => ({ trpcClient: api }));

const apps = [
	summary("gallery", { installed: true }),
	summary("notes", { category: "productivity", isNew: true, firstSeen: NOW }),
	summary("panel", { category: "monitoring", extraPermissions: true }),
];

beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
	Object.assign(api, makeApi());
	api.catalog.list.query.mockResolvedValue(catalogList(apps));
	api.catalog.get.query.mockResolvedValue(details());
	api.catalog.readme.query.mockResolvedValue(readme());
});

afterEach(() => {
	vi.useRealTimers();
});

const heading = (name: string) => screen.findByRole("heading", { name });
const rowsUnder = (name: string) =>
	screen
		.getByRole("heading", { name })
		.nextElementSibling?.querySelectorAll(".sto-row b");

describe("Discover", () => {
	it("shows the featured apps that exist, what is new and the categories", async () => {
		renderStore("/store");
		await heading("Good first apps");
		const heroes = [...document.querySelectorAll(".sto-hero b")].map(
			(e) => e.textContent,
		);
		expect(heroes).toEqual(["Gallery", "Panel"]);
		expect(
			[...(rowsUnder("New in the catalogs") ?? [])].map((e) => e.textContent),
		).toEqual(["Notes"]);
		expect(screen.getByText("Updated 3 d ago")).toBeTruthy();
		expect(
			screen.getByRole("link", { name: /Monitoring\s*1 app/ }),
		).toBeTruthy();
	});

	it("lists the templates that could not be converted in the refresh details", async () => {
		api.catalog.list.query.mockResolvedValue(
			catalogList(apps, {
				failed: [
					{ file: "odd.yaml", reason: "invalid YAML" },
					{ file: "huge.yaml", reason: "the file is too large" },
				],
			}),
		);
		renderStore("/store");
		const summaryLine = await screen.findByText(
			"2 templates could not be converted",
		);
		const details = summaryLine.closest("details") as HTMLElement;
		expect(
			within(details)
				.getAllByRole("listitem")
				.map((li) => li.textContent),
		).toEqual(["odd.yaml: invalid YAML", "huge.yaml: the file is too large"]);
	});

	it("has no refresh details when every template was converted", async () => {
		renderStore("/store");
		await heading("Browse by category");
		expect(screen.queryByText(/could not be converted/)).toBeNull();
	});

	it("hides 'New in the catalogs' when nothing is new", async () => {
		api.catalog.list.query.mockResolvedValue(catalogList([summary("gallery")]));
		renderStore("/store");
		await heading("Browse by category");
		expect(screen.queryByText("New in the catalogs")).toBeNull();
	});

	it("says there are no apps yet and refreshes", async () => {
		api.catalog.list.query.mockResolvedValue(
			catalogList([], { updatedAt: null }),
		);
		api.catalog.refresh.mutate.mockResolvedValue({ apps: 0 });
		renderStore("/store");
		await heading("No apps yet");
		await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
		await waitFor(() =>
			expect(api.catalog.refresh.mutate).toHaveBeenCalledTimes(1),
		);
	});

	it("shows a running refresh on the button and asks again until it ends", async () => {
		api.catalog.list.query.mockResolvedValue(
			catalogList([], { updatedAt: null, refreshing: true }),
		);
		api.catalog.refresh.mutate.mockResolvedValue({ started: true });
		renderStore("/store");
		await heading("No apps yet");
		expect(
			screen.getByRole("button", { name: "Refresh" }).getAttribute("aria-busy"),
		).toBe("true");
		expect(refreshPoll({ refreshing: true })).toBe(REFRESH_POLL_MS);
		expect(refreshPoll({ refreshing: false })).toBe(false);
		expect(refreshPoll(undefined)).toBe(false);
	});

	it("says when the catalog shown is the last good one", async () => {
		api.catalog.list.query.mockResolvedValue(
			catalogList(apps, { stale: "The catalog could not be refreshed" }),
		);
		renderStore("/store");
		await screen.findByText("Last good catalog: 3 d ago");
		expect(screen.getByRole("status").textContent).toContain(
			"You still see the last good copy",
		);
	});
});

describe("the lists", () => {
	it("searches all apps from the field", async () => {
		const { router } = renderStore("/store");
		await heading("Good first apps");
		await userEvent.type(screen.getByRole("searchbox"), "not");
		await heading("All apps");
		expect(router.state.location.search).toEqual({ q: "not" });
		expect(document.querySelectorAll(".sto-row")).toHaveLength(1);
	});

	it("shows the installed ones and one category", async () => {
		renderStore("/store/installed");
		await waitFor(() =>
			expect(document.querySelectorAll(".sto-row")).toHaveLength(1),
		);
		expect(
			within(document.body).getByText("Installed", { selector: ".badge" }),
		).toBeTruthy();
	});

	it("shows one category", async () => {
		renderStore("/store/category/monitoring");
		await heading("Monitoring");
		await waitFor(() =>
			expect(document.querySelectorAll(".sto-row")).toHaveLength(1),
		);
		expect(screen.getByText("Extra permissions")).toBeTruthy();
	});

	it("shows Photos and video at the old media address", async () => {
		renderStore("/store/category/media");
		await heading("Photos and video");
		await waitFor(() =>
			expect(
				[...document.querySelectorAll(".sto-row b")].map((e) => e.textContent),
			).toEqual(["Gallery"]),
		);
	});
});

describe("back from an app's page", () => {
	const scrollTo = (pane: HTMLElement, top: number) => {
		pane.scrollTop = top;
		fireEvent.scroll(pane);
	};
	const open = async () => {
		await userEvent.click(
			(await screen.findAllByRole("link", { name: /Panel/ }))[0] as Element,
		);
		await screen.findByRole("heading", { name: "What gets installed" });
	};

	it.each([
		["/store", "‹ Discover"],
		["/store/all", "‹ All apps"],
		["/store/all?q=pan", "‹ Search"],
		["/store/category/monitoring", "‹ Monitoring"],
	])("leads to %s again, where the list was left", async (from, label) => {
		const { router, container } = renderStore(from);
		// the pane that scrolls, as the window and the phone's screen have one
		container.style.overflowY = "auto";
		await screen.findAllByRole("link", { name: /Panel/ });
		scrollTo(container, 240);
		await open();
		expect(container.scrollTop).toBe(0);
		scrollTo(container, 60);
		await userEvent.click(screen.getByRole("link", { name: label }));
		await screen.findAllByRole("link", { name: /Panel/ });
		expect(router.state.location.href).toBe(from);
		expect(container.scrollTop).toBe(240);
	});

	it("starts another list at its top", async () => {
		const { router, container } = renderStore("/store/category/monitoring");
		container.style.overflowY = "auto";
		await heading("Monitoring");
		scrollTo(container, 240);
		router.history.push("/store/installed");
		await heading("Installed");
		expect(container.scrollTop).toBe(0);
	});

	it("is where the phone's back goes too", async () => {
		renderStore("/store/category/monitoring");
		await open();
		expect(parentHref("/store/app/coolify.panel")).toBe(
			"/store/category/monitoring",
		);
	});
});

describe("a source's page", () => {
	const rows = () => [...document.querySelectorAll(".sto-row")];
	const row = (name: string) =>
		rows().find((r) => r.querySelector("b")?.textContent === name);
	const badge = (name: string) => row(name)?.querySelector(".badge");

	beforeEach(() => {
		api.catalog.list.query.mockResolvedValue(catalogList(sourceTiles()));
	});

	it("lists every tile the source offers and opens its variant", async () => {
		renderStore("/store/source/coolify");
		await heading("Coolify");
		await waitFor(() => expect(rows()).toHaveLength(3));
		expect(row("Gitea")?.getAttribute("href")).toBe(
			"/store/app/coolify.gitea-with-postgresql",
		);
		expect(badge("Gitea")?.textContent).toBe("Coolify +2");
		// three setups of one source are no other source
		expect(badge("Wordpress")?.textContent).toBe("Coolify");
	});

	it("counts the other sources in a row's badge", async () => {
		renderStore("/store/source/runtipi");
		await waitFor(() => expect(rows()).toHaveLength(1));
		expect(badge("Gitea")?.textContent).toBe("Runtipi +2");
	});

	it("says there are no apps for a source that is none", async () => {
		renderStore("/store/source/nothing");
		await heading("nothing");
		await screen.findByText("No apps");
	});
});

describe("an app with setups and sources", () => {
	const gitea = (key: string, source: "runtipi" | "coolify") =>
		details({ key, source, name: "Gitea", choices: giteaChoices });
	const select = (name: string) =>
		screen.getByLabelText(name) as HTMLSelectElement;
	const open = async (key: string, source: "runtipi" | "coolify") => {
		api.catalog.get.query.mockResolvedValue(gitea(key, source));
		const view = renderStore(`/store/app/${key}`);
		await heading("Gitea");
		return view;
	};

	it("shows both choices, the page's one selected", async () => {
		await open("runtipi.gitea", "runtipi");
		expect(select("Setup").value).toBe("Standard");
		expect(select("Setup").options).toHaveLength(3);
		expect(select("Source").value).toBe("runtipi");
		expect([...select("Source").options].map((o) => o.textContent)).toEqual([
			"Runtipi",
			"CasaOS",
		]);
	});

	it("goes to the chosen source's template", async () => {
		const { router } = await open("runtipi.gitea", "runtipi");
		await userEvent.selectOptions(select("Source"), "casaos");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe("/store/app/casaos.gitea"),
		);
	});

	it("goes to the chosen setup, of a source that has it", async () => {
		const { router } = await open("runtipi.gitea", "runtipi");
		await userEvent.selectOptions(select("Setup"), "PostgreSQL");
		await waitFor(() =>
			expect(router.state.location.pathname).toBe(
				"/store/app/coolify.gitea-with-postgresql",
			),
		);
	});

	it("offers no source where one has the setup, and installs the page's template", async () => {
		await open("coolify.gitea-with-postgresql", "coolify");
		expect(select("Setup").value).toBe("PostgreSQL");
		expect(screen.queryByLabelText("Source")).toBeNull();
		expect(screen.getByRole("link", { name: "Get" }).getAttribute("href")).toBe(
			"/store/install/coolify.gitea-with-postgresql",
		);
	});

	it("says which source needs extra permissions", async () => {
		api.catalog.get.query.mockResolvedValue(
			details({
				key: "runtipi.gitea",
				source: "runtipi",
				name: "Gitea",
				choices: giteaChoices.map((c) =>
					c.key === "casaos.gitea" ? { ...c, extraPermissions: true } : c,
				),
			}),
		);
		renderStore("/store/app/runtipi.gitea");
		await heading("Gitea");
		expect([...select("Source").options].map((o) => o.textContent)).toEqual([
			"Runtipi",
			"CasaOS · Extra permissions",
		]);
	});

	it.each([
		[true, 1],
		[false, 0],
	])(
		"says installed for the chosen template only (%s), whatever its tile says",
		async (installed, badges) => {
			api.catalog.list.query.mockResolvedValue(
				catalogList([
					summary("gitea", {
						key: "runtipi.gitea",
						installed: true,
						choices: giteaChoices,
					}),
				]),
			);
			api.catalog.get.query.mockResolvedValue({
				...gitea("runtipi.gitea", "runtipi"),
				installed,
			});
			renderStore("/store/app/runtipi.gitea");
			await heading("Gitea");
			expect(
				screen.queryAllByText("Installed", { selector: ".badge" }),
			).toHaveLength(badges);
		},
	);

	it("has no selects for an app of one template", async () => {
		renderStore("/store/app/coolify.gallery");
		await heading("Gallery");
		expect(screen.queryByLabelText("Setup")).toBeNull();
		expect(screen.queryByLabelText("Source")).toBeNull();
		expect(screen.queryByText("Also available from")).toBeNull();
	});
});

describe("repository provenance", () => {
	it("names a community repository separately from its adapter format", async () => {
		api.catalog.get.query.mockResolvedValue(
			details({
				key: "linuxserver.firefox",
				source: "linuxserver",
				appId: "firefox",
				name: "Firefox",
			}),
		);
		renderStore("/store/app/linuxserver.firefox");
		expect(
			await screen.findByText("From LinuxServer · Community catalog"),
		).toBeTruthy();
	});
});

describe("an app's page", () => {
	it("shows the facts, what gets installed and Get", async () => {
		renderStore("/store/app/coolify.gallery");
		await heading("Gallery");
		expect(screen.getByText("postgres:16-alpine")).toBeTruthy();
		expect(screen.getByText("Install", { selector: "dt" })).toBeTruthy();
		expect(screen.queryByText("Setup", { selector: "dt" })).toBeNull();
		expect(
			screen.getByText(/neod checks what the compose file asks for/),
		).toBeTruthy();
		expect(screen.getByRole("link", { name: "Get" }).getAttribute("href")).toBe(
			"/store/install/coolify.gallery",
		);
	});

	it("links to the project, its documentation and the template, each in a new tab", async () => {
		renderStore("/store/app/coolify.gallery");
		await heading("Gallery");
		const links = within(
			screen.getByRole("list", { name: "Links" }),
		).getAllByRole("link");
		expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
			["Source code ↗", "https://github.com/example/gallery"],
			["Documentation ↗", "https://example.org/gallery/docs"],
			[
				"Catalog template ↗",
				"https://github.com/coollabsio/coolify/blob/main/templates/compose/gallery.yaml",
			],
		]);
		for (const a of links) {
			expect(a.getAttribute("target")).toBe("_blank");
			expect(a.getAttribute("rel")).toBe("noopener noreferrer");
		}
	});

	it("leaves out a link the app does not have, and one that is not a web address", async () => {
		api.catalog.get.query.mockResolvedValue(
			details({
				links: {
					repo: null,
					documentation: "javascript:alert(1)",
					template: null,
				},
			}),
		);
		renderStore("/store/app/coolify.gallery");
		await heading("Gallery");
		expect(screen.queryByRole("list", { name: "Links" })).toBeNull();
	});

	it("shows the README with its pictures in a gallery", async () => {
		renderStore("/store/app/coolify.gallery");
		await heading("About this app");
		await screen.findByText("Keep your pictures.");
		const thumbs = within(
			screen.getByRole("list", { name: "Pictures from the README" }),
		).getAllByRole("img");
		expect(thumbs.map((i) => i.getAttribute("src"))).toEqual([
			"/api/catalog/readme-image/coolify.gallery/0123456789abcdef",
			"/api/catalog/readme-image/coolify.gallery/fedcba9876543210",
		]);
		expect(api.catalog.readme.query).toHaveBeenCalledWith({
			key: "coolify.gallery",
		});
		// nothing on the page loads from another site
		for (const img of document.querySelectorAll("img"))
			expect(img.getAttribute("src") ?? "").not.toMatch(/^(https?:)?\/\//);
	});

	it("opens a picture larger", async () => {
		renderStore("/store/app/coolify.gallery");
		await userEvent.click(
			await screen.findByRole("button", { name: /Open picture 2 of 2/ }),
		);
		const dialog = await screen.findByRole("dialog");
		expect(within(dialog).getByRole("img").getAttribute("src")).toBe(
			"/api/catalog/readme-image/coolify.gallery/fedcba9876543210",
		);
	});

	it.each([
		["none", "This project has no README."],
		["offline", "README not available: neod could not reach GitHub just now."],
		[
			"no-source",
			"README not available: the template does not say where the project lives.",
		],
	] as const)("says why there is no README (%s)", async (state, text) => {
		api.catalog.readme.query.mockResolvedValue(
			readme({ state, markdown: "", images: [], base: null, fetchedAt: null }),
		);
		renderStore("/store/app/coolify.gallery");
		await screen.findByText(text);
		expect(
			screen.queryByRole("list", { name: "Pictures from the README" }),
		).toBeNull();
	});

	it("says when the README is an older copy, and when it is cut", async () => {
		api.catalog.readme.query.mockResolvedValue(
			readme({ stale: true, truncated: true, images: [] }),
		);
		renderStore("/store/app/coolify.gallery");
		await screen.findByText(/Shown from a copy fetched 1 h ago/);
		expect(screen.getByText(/this is the start of it/)).toBeTruthy();
	});

	it("shows the rest of the page while the README is slow, and when it fails", async () => {
		api.catalog.readme.query.mockReturnValue(new Promise(() => {}));
		renderStore("/store/app/coolify.gallery");
		await heading("Gallery");
		expect(screen.getByText("postgres:16-alpine")).toBeTruthy();
		expect(
			screen.getByRole("heading", { name: "About this app" }),
		).toBeTruthy();
	});

	it("shows a failed README as not available", async () => {
		api.catalog.readme.query.mockRejectedValue(
			new Error("Docker is not enabled"),
		);
		renderStore("/store/app/coolify.gallery");
		await screen.findByText(/README not available: Docker is not enabled/);
	});

	it("offers the stack editor for a manual app and says why", async () => {
		api.catalog.get.query.mockResolvedValue(
			details({ level: "manual", manualReason: "It builds from files." }),
		);
		renderStore("/store/app/coolify.gallery");
		await screen.findByRole("link", { name: "Open in stack editor" });
		expect(screen.getByText(/It builds from files\./)).toBeTruthy();
	});

	it("says that the source no longer maintains a template", async () => {
		api.catalog.get.query.mockResolvedValue(details({ unmaintained: true }));
		renderStore("/store/app/coolify.gallery");
		await heading("Gallery");
		expect(screen.getByText("Not maintained")).toBeTruthy();
		expect(
			screen.getByText(/Coolify no longer maintains this template/),
		).toBeTruthy();
	});
});

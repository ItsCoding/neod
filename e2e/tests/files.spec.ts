import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/mock-server.ts";
import { appFrame, gotoApp, phoneDock } from "../fixtures/native.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Files app in the native shell, on the mock host: its root is a folder of the test (`server.filesDir`), seeded with
// README.md, notes/todo.txt, projects/demo/main.py, .profile and a link. On the desktop it is one window beside the Terminal
// window; on the phone it is an app of its own (places list, then a folder, then a file). The Terminal's Files button opens it
// at the session's folder. (A machine's own files are tested in
// files-machines.spec.ts; here an address that names a machine where none can be opened is refused.)

test.use({
	serverEnv: { NEO_FEATURES: "home,machines,terminal,settings,desktop" },
});

// The desktop cases run in the desktop project, the cases whose title says "on the phone" in the phone project.
test.beforeEach(({ isMobile }, testInfo) => {
	const phone = testInfo.title.includes("on the phone");
	test.skip(Boolean(isMobile) !== phone, "runs in the other project");
});

/** The open session is attached: the desktop status bar says who controls it, the phone's status line says connected. */
const connected = (page: Page) =>
	expect(page.locator(".trm-status, .trm-pstat")).toContainText(
		/Controller|Connected/,
	);

/** Creates a host session from the Terminal's New session tile, as the owner does, and waits until this page controls it. */
async function newSession(page: Page, name: string) {
	await gotoApp(page, "/terminal/sessions");
	await page
		.getByRole("region", { name: "Start" })
		.getByRole("link", { name: /New session/ })
		.click();
	const dialog = page.getByRole("dialog", { name: "New terminal session" });
	await dialog.getByLabel("Session name").fill(name);
	await dialog
		.getByRole("button", { name: /^(Create|Start) session$/ })
		.click();
	await connected(page);
}

const row = (frame: Locator, name: string) =>
	frame.getByRole("row", { name, exact: true });

async function rowMenu(page: Page, frame: Locator, name: string, item: RegExp) {
	await frame.getByRole("button", { name: `Actions for ${name}` }).click();
	await page.getByRole("menuitem", { name: item }).click();
}

const filesWindow = (page: Page) =>
	page
		.locator("section.wm-win")
		.filter({ has: page.locator('[data-app-frame="files"]') });
const terminalWindow = (page: Page) =>
	page
		.locator("section.wm-win")
		.filter({ has: page.locator('[data-app-frame="terminal"]') });
/** The Files button of the open Terminal session (the toolbar on the desktop, the header on the phone). */
const sessionFilesButton = (page: Page) =>
	appFrame(page, "terminal").getByRole("button", {
		name: "Files",
		exact: true,
	});
/** Brings an app's window forward through its Dock button (windows open over each other), unless it already is in front. */
async function raiseFromDock(page: Page, app: string) {
	const win = page.locator(`section.wm-win[data-app="${app.toLowerCase()}"]`);
	if ((await win.getAttribute("class"))?.includes("is-focus")) return;
	await page
		.getByRole("toolbar", { name: "Dock" })
		.getByRole("button", { name: app, exact: true })
		.click();
}
/**
 * Brings the Files window forward through its Dock menu: a click on the Dock's Files icon opens a new window (every launch of
 * Files does), so the windows are reached from the menu that lists them.
 */
async function raiseFilesFromDock(page: Page) {
	const win = page.locator('section.wm-win[data-app="files"]');
	if ((await win.getAttribute("class"))?.includes("is-focus")) return;
	await page
		.getByRole("toolbar", { name: "Dock" })
		.getByRole("button", { name: "Files", exact: true })
		.click({ button: "right" });
	await page.getByRole("menuitem", { name: /^Files/ }).click();
}
const places = (frame: Locator) =>
	frame.getByRole("navigation", { name: "Places" });

test.describe("Files in the native shell", () => {
	test("browse, edit and save, upload, download, create and delete, with the terminal working beside", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await newSession(page, "files");

		// The Terminal's Files button opens the Files app as a window beside the Terminal window.
		await expect(filesWindow(page)).toHaveCount(0);
		await sessionFilesButton(page).click();
		const files = appFrame(page, "files");
		await expect(files).toBeVisible();
		await expect(filesWindow(page)).toHaveCount(1);
		await expect(terminalWindow(page)).toBeVisible();
		// The places and the tree are the window's sidebar. The session's folder is on the developer's machine, not in the mock
		// root: the browser shows the root.
		await expect(places(files)).toBeVisible();
		await expect(
			files.getByRole("navigation", { name: "Folder tree" }),
		).toBeVisible();
		await expect(row(files, "README.md")).toBeVisible();
		await expect(row(files, ".profile")).toBeHidden();
		await files.getByRole("button", { name: "Show hidden files" }).click();
		await expect(row(files, ".profile")).toBeVisible();
		await files.getByRole("button", { name: "Show hidden files" }).click();

		// The terminal keeps working while the Files window is open (its window is brought forward by its title bar).
		await raiseFromDock(page, "Terminal");
		await page.locator(".trm-xt").click({ position: { x: 4, y: 4 } });
		await page.keyboard.type("echo beside-the-window");
		await page.keyboard.press("Enter");
		await expect(
			page
				.locator(".xterm-rows > div")
				.filter({ hasText: /^beside-the-window\s*$/ }),
		).toHaveCount(1);
		await raiseFilesFromDock(page);

		// Browse into a folder, edit a file, save with Ctrl/Cmd+S.
		await row(files, "notes").dblclick();
		await expect(row(files, "todo.txt")).toBeVisible();
		await row(files, "todo.txt").dblclick();
		const editor = files.getByLabel("Contents of todo.txt");
		await expect(editor).toHaveValue("buy milk\nwrite docs\n");
		// the open file is in the window's address: a reload or a link comes back to it
		await editor.click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type("ship it");
		await expect(
			files.getByRole("img", { name: "Unsaved changes" }),
		).toBeVisible();
		await page.keyboard.press("ControlOrMeta+s");
		await expect(
			files.getByRole("img", { name: "Unsaved changes" }),
		).toBeHidden();
		expect(
			readFileSync(join(server.filesDir, "notes", "todo.txt"), "utf8"),
		).toBe("buy milk\nwrite docs\nship it");

		// Someone changes the file meanwhile: the save is a conflict, and Overwrite settles it.
		await page.keyboard.type("!");
		const file = join(server.filesDir, "notes", "todo.txt");
		writeFileSync(file, "changed behind your back");
		const later = new Date(Date.now() + 10_000);
		utimesSync(file, later, later);
		await page.keyboard.press("ControlOrMeta+s");
		await expect(
			files.getByText("This file changed on the host"),
		).toBeVisible();
		await files.getByRole("button", { name: "Overwrite" }).click();
		await expect(files.getByText("This file changed on the host")).toBeHidden();
		expect(readFileSync(file, "utf8")).toBe("buy milk\nwrite docs\nship it!");

		// Closing with unsaved changes asks first.
		await editor.click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type("?");
		await files.getByRole("button", { name: "Close the editor" }).click();
		const discard = page.getByRole("dialog", {
			name: "Discard unsaved changes?",
		});
		await expect(discard).toBeVisible();
		await discard.getByRole("button", { name: "Discard changes" }).click();
		await expect(row(files, "todo.txt")).toBeVisible();

		// Upload by the button (the drop uses the same queue); the name is taken the second time.
		await files.getByRole("button", { name: "Parent folder" }).click();
		const picker = files.getByTestId("fb-picker");
		await picker.setInputFiles({
			name: "uploaded.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("sent from the browser"),
		});
		await expect(files.getByText("Uploaded", { exact: true })).toBeVisible();
		await expect(row(files, "uploaded.txt")).toBeVisible();
		expect(readFileSync(join(server.filesDir, "uploaded.txt"), "utf8")).toBe(
			"sent from the browser",
		);
		await picker.setInputFiles({
			name: "uploaded.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("second version"),
		});
		await expect(
			files.getByText("Already exists", { exact: true }),
		).toBeVisible();
		expect(readFileSync(join(server.filesDir, "uploaded.txt"), "utf8")).toBe(
			"sent from the browser",
		);
		await files.getByRole("button", { name: "Replace" }).click();
		await expect
			.poll(() => readFileSync(join(server.filesDir, "uploaded.txt"), "utf8"))
			.toBe("second version");

		// Download streams the file as an attachment.
		const [download] = await Promise.all([
			page.waitForEvent("download"),
			rowMenu(page, files, "uploaded.txt", /Download/),
		]);
		expect(download.suggestedFilename()).toBe("uploaded.txt");
		const downloaded = await download.path();
		expect(readFileSync(downloaded, "utf8")).toBe("second version");

		// New folder, then delete: a file after one click, a folder with content only when its name is typed.
		await files.getByRole("button", { name: "New", exact: true }).click();
		await page.getByRole("menuitem", { name: /New folder/ }).click();
		const newFolder = page.getByRole("dialog", { name: "New folder" });
		await newFolder.getByLabel("Name").fill("scratch");
		await newFolder.getByRole("button", { name: "Create" }).click();
		await expect(row(files, "scratch")).toBeVisible();
		expect(existsSync(join(server.filesDir, "scratch"))).toBe(true);

		await rowMenu(page, files, "uploaded.txt", /Delete/);
		const deleteFile = page.getByRole("dialog", { name: "Delete this file?" });
		await deleteFile.getByRole("button", { name: "Delete file" }).click();
		await expect(row(files, "uploaded.txt")).toBeHidden();
		// a single delete says what it did, by name
		await expect(page.getByText("Deleted uploaded.txt")).toBeVisible();
		await expect
			.poll(() => existsSync(join(server.filesDir, "uploaded.txt")))
			.toBe(false);

		await rowMenu(page, files, "projects", /Delete/);
		const deleteFolder = page.getByRole("dialog", {
			name: "Delete this folder?",
		});
		const confirm = deleteFolder.getByRole("button", { name: "Delete folder" });
		await expect(
			deleteFolder.getByLabel("Type projects to confirm"),
		).toBeVisible();
		await expect(confirm).toBeDisabled();
		await deleteFolder.getByLabel("Type projects to confirm").fill("projects");
		await confirm.click();
		await expect(row(files, "projects")).toBeHidden();
		await expect
			.poll(() => existsSync(join(server.filesDir, "projects")))
			.toBe(false);

		// A link into a folder opens a new Files window there, beside the one that came back with the reload.
		await gotoApp(page, "/files?path=%2Fnotes");
		await expect(filesWindow(page)).toHaveCount(2);
		await expect(row(filesWindow(page).last(), "todo.txt")).toBeVisible();
	});

	test("every launch of Files opens a window of its own; a link with an instance comes to that window", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files?instance=k3j2h1&path=%2Fnotes");
		await expect(filesWindow(page)).toHaveCount(1);
		await expect(row(appFrame(page, "files"), "todo.txt")).toBeVisible();
		// the Terminal's Files button (a second way in) is a new window
		await newSession(page, "again");
		await sessionFilesButton(page).click();
		await expect(filesWindow(page)).toHaveCount(2);
		// a link with the instance of a window that is open is that window: nothing new opens
		await gotoApp(page, "/files?instance=k3j2h1");
		await expect(filesWindow(page)).toHaveCount(2);
	});

	test("the places in the sidebar reach shares, stacks and images, and a share can be written", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files");
		const files = appFrame(page, "files");
		await expect(row(files, "README.md")).toBeVisible();

		await places(files).getByRole("button", { name: "Shares" }).click();
		await expect(row(files, "nas")).toBeVisible();
		await row(files, "nas").dblclick();
		await expect(row(files, "share.txt")).toBeVisible();

		// A write into a share goes through the roots helper (the mock runs the same routing and the same folder confinement).
		await files.getByRole("button", { name: "New", exact: true }).click();
		await page.getByRole("menuitem", { name: /New folder/ }).click();
		const dialog = page.getByRole("dialog", { name: "New folder" });
		await dialog.getByLabel("Name").fill("from-the-browser");
		await dialog.getByRole("button", { name: "Create" }).click();
		await expect(row(files, "from-the-browser")).toBeVisible();
		expect(
			existsSync(
				join(server.filesDir, "mnt", "neo", "nas", "from-the-browser"),
			),
		).toBe(true);

		// Apps and System are folded until they are opened once
		await places(files).getByRole("button", { name: "Apps" }).click();
		await places(files).getByRole("button", { name: "Stacks" }).click();
		await expect(row(files, "demo")).toBeVisible();
		await places(files).getByRole("button", { name: "System" }).click();
		await places(files).getByRole("button", { name: "Machine images" }).click();
		await expect(row(files, "disk.img")).toBeVisible();
		await places(files).getByRole("button", { name: "Home" }).click();
		await expect(row(files, "README.md")).toBeVisible();
	});

	test("the sidebar is resized by a drag and by the keys, double click resets it, and the width is kept after a reload", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files");
		const files = appFrame(page, "files");
		await expect(row(files, "README.md")).toBeVisible();
		const handle = files.getByRole("separator", { name: "Resize the sidebar" });
		const side = files.locator(".nx-side");
		const width = async () => (await side.boundingBox())?.width ?? 0;
		await expect(handle).toHaveAttribute("aria-valuenow", "232");
		expect(Math.round(await width())).toBe(232);

		// keys
		await handle.focus();
		await page.keyboard.press("ArrowRight");
		await page.keyboard.press("ArrowRight");
		await expect(handle).toHaveAttribute("aria-valuenow", "264");
		await page.keyboard.press("Home");
		await expect(handle).toHaveAttribute("aria-valuenow", "180");

		// a drag by the mouse follows the pointer
		const box = await handle.boundingBox();
		if (!box) throw new Error("no handle box");
		const y = box.y + box.height / 2;
		const x = box.x + box.width / 2;
		await page.mouse.move(x, y);
		await page.mouse.down();
		await page.mouse.move(x + 90, y, { steps: 6 });
		await page.mouse.up();
		await expect(handle).toHaveAttribute("aria-valuenow", "270");
		expect(Math.round(await width())).toBe(270);

		// the folder tree uses the extra width (at 232 px it is about 200 px wide inside the paddings)
		expect(
			(await files.locator(".fb-tree-side").boundingBox())?.width ?? 0,
		).toBeGreaterThan(220);

		// the file list gives way: the sidebar and the main part still fit the window
		const main = files.locator(".nx-main");
		expect((await main.boundingBox())?.width ?? 0).toBeGreaterThan(320);

		// kept per browser: a reload starts at the width it was left at
		await page.reload();
		await expect(row(appFrame(page, "files"), "README.md")).toBeVisible();
		await expect(filesWindow(page)).toHaveCount(1);
		await expect(
			appFrame(page, "files").getByRole("separator", {
				name: "Resize the sidebar",
			}),
		).toHaveAttribute("aria-valuenow", "270");

		// double click: the default again
		await appFrame(page, "files")
			.getByRole("separator", { name: "Resize the sidebar" })
			.dblclick();
		await expect(
			appFrame(page, "files").getByRole("separator", {
				name: "Resize the sidebar",
			}),
		).toHaveAttribute("aria-valuenow", "232");
	});

	test("a folder goes up whole, several items are ticked, moved by a drag, zipped and deleted after one question", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files");
		const files = appFrame(page, "files");
		await expect(row(files, "README.md")).toBeVisible();

		// A folder chosen with the picker: its folders and files arrive as they are.
		const local = mkdtempSync(join(tmpdir(), "neo-e2e-folder-"));
		mkdirSync(join(local, "album", "sub"), { recursive: true });
		writeFileSync(join(local, "album", "a.txt"), "first");
		writeFileSync(join(local, "album", "sub", "b.txt"), "second");
		await files
			.getByTestId("fb-folder-picker")
			.setInputFiles(join(local, "album"));
		await expect(files.getByText(/2 files/)).toBeVisible();
		await expect(row(files, "album")).toBeVisible();
		expect(
			readFileSync(join(server.filesDir, "album", "sub", "b.txt"), "utf8"),
		).toBe("second");
		rmSync(local, { recursive: true, force: true });

		// A drag onto a folder row moves the item into it.
		await row(files, "README.md").dragTo(row(files, "album"));
		await expect(page.getByText("Moved 1 item")).toBeVisible();
		await expect(row(files, "README.md")).toBeHidden();
		expect(existsSync(join(server.filesDir, "album", "README.md"))).toBe(true);

		// Tick two items: the bar says how many, and Delete asks once, listing the count; Cancel keeps everything.
		await files.getByRole("checkbox", { name: "Select album" }).check();
		await files.getByRole("checkbox", { name: "Select notes" }).check();
		const bar = files.getByRole("toolbar", { name: "Selected items" });
		await expect(bar.getByText("2 selected")).toBeVisible();

		// Two items are one zip.
		const download = page.waitForEvent("download");
		await bar.getByRole("button", { name: "Download as zip" }).click();
		expect((await download).suggestedFilename()).toMatch(/\.zip$/);

		await bar.getByRole("button", { name: "Delete" }).click();
		const confirm = page.getByRole("dialog", { name: "Delete 2 items?" });
		await expect(confirm).toBeVisible();
		await confirm.getByRole("button", { name: "Cancel" }).click();
		expect(existsSync(join(server.filesDir, "album"))).toBe(true);
		expect(existsSync(join(server.filesDir, "notes"))).toBe(true);

		await bar.getByRole("button", { name: "Delete" }).click();
		const again = page.getByRole("dialog", { name: "Delete 2 items?" });
		// folders go with everything in them: the count is typed, and Delete waits for it
		await expect(
			again.getByRole("button", { name: "Delete 2 items", exact: true }),
		).toBeDisabled();
		await again.getByLabel("Type 2 to confirm").fill("2");
		await again
			.getByRole("button", { name: "Delete 2 items", exact: true })
			.click();
		await expect(page.getByText("Deleted 2 items")).toBeVisible();
		expect(existsSync(join(server.filesDir, "album"))).toBe(false);
		expect(existsSync(join(server.filesDir, "notes"))).toBe(false);
	});

	test("a session opens the Files window at its folder: 'Open in terminal' types cd and brings the Terminal forward", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await newSession(page, "cd");
		await sessionFilesButton(page).click();
		const files = appFrame(page, "files");
		await expect(row(files, "notes")).toBeVisible();
		await rowMenu(page, files, "notes", /Open in terminal/);
		// the shell got `cd '<path>'`; the mock root is not a real directory of the machine, so the shell says so
		await expect(
			page.locator(".xterm-rows > div").filter({ hasText: /cd '\/notes'/ }),
		).not.toHaveCount(0);
	});

	test("a host session is not a machine: the remote view refuses to label the host's files with a machine's name, and 'Back to your files' goes to the host's files", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await newSession(page, "remote");
		const id = await page.evaluate(async () => {
			const response = await fetch(
				`/trpc/terminal.sessions.list?batch=1&input=${encodeURIComponent(JSON.stringify({ 0: {} }))}`,
			);
			const body = (await response.json()) as {
				result: { data: { id: string }[] };
			}[];
			return body[0]?.result.data[0]?.id;
		});
		expect(id).toMatch(/^[a-z0-9]{10}$/);
		// A host session reaches the host: the address names a machine that the session does not reach. The session is not gone
		// through, and the machine is asked for by itself. This server has no machine terminals (`terminal.vms`), so the view says
		// so and shows no files (and no banner with the machine's name): never the host's files under it.
		await gotoApp(
			page,
			`/files?target=vm-web&path=%2Fhome%2Fdev&session=${id}`,
		);
		const files = appFrame(page, "files");
		// the Terminal window opened first and sits over the Files window: put it away
		await terminalWindow(page)
			.getByRole("button", { name: "Minimize" })
			.click();
		const banner = files.getByRole("region", { name: "Remote files" });
		await expect(
			files.getByText("Cannot open the files of vm-web"),
		).toBeVisible();
		await expect(files.getByText(/terminal\.vms is off/)).toBeVisible();
		await expect(banner).toHaveCount(0);
		await expect(row(files, "README.md")).toHaveCount(0);
		await files.getByRole("button", { name: "Back to your files" }).click();
		await expect(
			files.getByText("Cannot open the files of vm-web"),
		).toBeHidden();
		await expect(row(files, "README.md")).toBeVisible();
	});
});

test.describe("Files on the phone", () => {
	test("on the phone: places, then a folder, then a file; back goes up one screen at a time", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files");
		const files = appFrame(page, "files");
		// the root is the list of places, each with its path
		const list = files.getByRole("list", { name: "Favorites" });
		await expect(list).toBeVisible();
		await expect(list.getByRole("link", { name: /Home/ })).toBeVisible();
		await expect(
			files
				.getByRole("list", { name: "Locations" })
				.getByRole("link", { name: /Shares/ }),
		).toBeVisible();
		await list.getByRole("link", { name: /Home/ }).click();
		await expect(row(files, "README.md")).toBeVisible();
		await expect(phoneDock(page)).toBeVisible();

		// a file is a screen on top of its folder
		await row(files, "notes").click();
		await row(files, "notes").dblclick();
		await expect(row(files, "todo.txt")).toBeVisible();
		await row(files, "todo.txt").dblclick();
		const editor = files.getByLabel("Contents of todo.txt");
		await expect(editor).toHaveValue("buy milk\nwrite docs\n");
		await editor.click();
		await page.keyboard.press("ControlOrMeta+End");
		await page.keyboard.type("on the phone");
		await files.getByRole("button", { name: "Save" }).click();
		await expect
			.poll(() =>
				readFileSync(join(server.filesDir, "notes", "todo.txt"), "utf8"),
			)
			.toBe("buy milk\nwrite docs\non the phone");

		// back: the folder, then the places list
		await page.getByRole("button", { name: /^Back to/ }).click();
		await expect(row(files, "todo.txt")).toBeVisible();
		await expect(files.getByLabel("Contents of todo.txt")).toBeHidden();
		await page.getByRole("button", { name: /^Back to/ }).click();
		await expect(list).toBeVisible();
	});

	test("on the phone: an upload is a bar that opens the Uploads sheet, and the folder tree is a sheet", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await gotoApp(page, "/files?path=%2F");
		const files = appFrame(page, "files");
		await expect(row(files, "README.md")).toBeVisible();
		await files.getByTestId("fb-picker").setInputFiles({
			name: "from-the-phone.txt",
			mimeType: "text/plain",
			buffer: Buffer.from("sent from the phone"),
		});
		const bar = files.getByRole("button", { name: /^Uploads/ });
		await expect(bar).toContainText("1 uploaded");
		expect(
			readFileSync(join(server.filesDir, "from-the-phone.txt"), "utf8"),
		).toBe("sent from the phone");
		await bar.click();
		const sheet = page.getByRole("dialog", { name: "Uploads" });
		await expect(sheet.getByText("from-the-phone.txt")).toBeVisible();
		await sheet.getByRole("button", { name: "Done" }).click();
		await expect(sheet).toBeHidden();

		// the narrow bar keeps the tree in More
		await files.getByRole("button", { name: "More actions" }).click();
		await page.getByRole("button", { name: "Folder tree" }).click();
		const tree = page.getByRole("dialog", { name: "Folder tree" });
		await tree.getByRole("treeitem", { name: /notes/ }).click();
		await expect(tree).toBeHidden();
		await expect(row(files, "todo.txt")).toBeVisible();
	});

	test("on the phone: a session's Files button opens Files full screen, and back returns to the session", async ({
		page,
		server,
	}) => {
		await firstRunSetup(page, server);
		await newSession(page, "pocket");
		// the phone's header keeps Files in its "More" menu
		await page.getByRole("button", { name: "More", exact: true }).click();
		await page
			.getByRole("dialog", { name: "More" })
			.getByRole("button", { name: "Files", exact: true })
			.click();
		const files = appFrame(page, "files");
		await expect(files).toBeVisible();
		await expect(appFrame(page, "terminal")).toBeHidden();
		await expect(row(files, "README.md")).toBeVisible();
		await page.getByRole("button", { name: /^Back to/ }).click();
		await expect(appFrame(page, "terminal")).toBeVisible();
		await connected(page);
	});
});

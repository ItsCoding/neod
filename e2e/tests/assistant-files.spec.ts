import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Page } from "@playwright/test";
import {
	composer,
	expect,
	type FakeAnthropic,
	isPhone,
	newChat,
	send,
	storeKey,
	test,
} from "../fixtures/assistant.ts";
import {
	composeWrite,
	DOCKERFILE_EDIT,
	deployAfterBuild,
	dockerfileEditAndBuild,
	FILES_STACK,
	IMAGE_PROJECT,
	writeEditDelete,
} from "../fixtures/assistant-scenarios.ts";
import type { MockServer } from "../fixtures/mock-server.ts";
import { firstRunSetup } from "../fixtures/session.ts";

// The Assistant's file and image tools against NEO_HOST=mock and the fake Anthropic API (no call leaves the machine): it edits the
// Dockerfile of an image project, builds the image and deploys a stack that runs it, with the existing tools; a delete asks even in
// Normal; the compose file of a stack is not a file tool's. The mock host fakes the Docker build, so what the spec checks is the
// panel's side: the files on disk, the builds, the revisions and the audit rows.
// E2E_STACKS_IN_FILES puts the stacks folder (and with it `.images`) where the Files app shows /srv/stacks.

test.use({
	serverEnv: {
		NEO_FEATURES: "home,machines,terminal,settings,docker,assistant",
		E2E_STACKS_IN_FILES: "1",
	},
});

const stacks = (server: MockServer) => join(server.filesDir, "srv", "stacks");
const images = (server: MockServer) =>
	join(stacks(server), ".images", IMAGE_PROJECT);

const approvalCard = (page: Page) =>
	page.locator(".asst-ap", { hasText: "Needs your approval" });
const allow = (page: Page) =>
	page.getByRole("button", { name: "Allow", exact: true });
const deny = (page: Page) =>
	page.getByRole("button", { name: "Deny", exact: true });
const clean = (fake: FakeAnthropic) => expect(fake.violations()).toEqual([]);
const LONG = { timeout: 60_000 };

/** Reads the panel's database (read only; the server has it open). */
function query<T>(server: MockServer, sql: string): T[] {
	const db = new DatabaseSync(server.dbPath, { readOnly: true });
	try {
		return db.prepare(sql).all() as T[];
	} finally {
		db.close();
	}
}

/** The level of the chat: the three-way switch on the desktop, the "Autonomy and model" sheet on the phone. */
async function setLevel(page: Page, level: "Ask" | "Normal") {
	if (isPhone(page)) {
		await page.getByRole("button", { name: /^(Ask|Normal|Auto) · / }).click();
		await page
			.getByRole("dialog", { name: "Autonomy and model" })
			.getByRole("button", { name: new RegExp(`^${level} `) })
			.click();
		const sheet = page.getByRole("dialog", { name: "Autonomy and model" });
		if (await sheet.isVisible())
			await sheet.getByRole("button", { name: "Close" }).click();
	} else {
		await page
			.getByRole("group", { name: "Autonomy" })
			.getByRole("button", { name: level, exact: true })
			.click();
	}
}

/** The image project `hello`, made in Docker > Images, with a two-file build context written straight into its folder. */
async function createProject(page: Page, server: MockServer) {
	await page.goto("/docker/images");
	// (the phone's navigation bar has the same action as the page; the page's own button comes last)
	await page
		.locator('[data-app-frame="docker"]')
		.first()
		.getByRole("button", { name: "From Dockerfile" })
		.last()
		.click();
	const create = page.getByRole("dialog", { name: "From Dockerfile" });
	await create.getByLabel("Name").fill(IMAGE_PROJECT);
	await create.getByRole("button", { name: "Create" }).click();
	await expect(page).toHaveURL(
		new RegExp(`/docker/images/${IMAGE_PROJECT}/files$`),
	);
	mkdirSync(images(server), { recursive: true });
	writeFileSync(
		join(images(server), "Dockerfile"),
		"FROM debian:13-slim\nCOPY msg.txt /msg.txt\n",
	);
	writeFileSync(join(images(server), "msg.txt"), "one\n");
}

/** Build #1 from the Builds tab, until it has succeeded. */
async function buildFirst(page: Page) {
	await page.goto(`/docker/images/${IMAGE_PROJECT}/builds`);
	await page.getByRole("button", { name: "Build", exact: true }).click();
	await expect(page.getByRole("row", { name: /#1\b/ })).toContainText(
		"Succeeded",
		LONG,
	);
}

/** An inline stack from the wizard, deployed once (r1). */
async function createStack(page: Page, compose?: string) {
	await page.goto("/docker/new");
	if (compose) {
		const editor = page.getByRole("textbox", { name: /compose/i }).first();
		const checked = page.waitForResponse(
			(r) =>
				r.url().includes("stacks.compose.validate") &&
				(r.request().postData() ?? "").includes("local/hello"),
		);
		await editor.fill(compose);
		await checked;
	}
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByLabel("Stack name").fill(FILES_STACK);
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue/ }).click();
	await page.getByRole("button", { name: /Continue|Skip/ }).click();
	await expect(page.getByText("Review and deploy")).toBeVisible();
	await page.getByRole("button", { name: "Deploy stack" }).click();
	await expect(page).toHaveURL(new RegExp(`/docker/${FILES_STACK}$`), {
		timeout: 40_000,
	});
	await expect(page.getByText("Running").first()).toBeVisible();
}

/** The Assistant with its key stored, and the level of the chat set. */
async function openChat(page: Page, level: "Ask" | "Normal") {
	await page.goto("/assistant");
	// the desktop's window opens on a new chat, the phone's app on its chat list
	if (isPhone(page)) await newChat(page);
	await expect(composer(page)).toBeVisible();
	await storeKey(page);
	await setLevel(page, level);
}

test.describe("file and image tools", () => {
	test("in Ask: edits a Dockerfile, builds the image and deploys the stack that runs it, each change after a card", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(300_000);
		await firstRunSetup(page, server);
		await createProject(page, server);
		await buildFirst(page);
		await createStack(
			page,
			"services:\n  web:\n    image: local/hello:latest\n    command: sleep 3600\n",
		);
		await openChat(page, "Ask");

		// 1. Read (no card), edit (a card with the diff), build (a card).
		fake.script(dockerfileEditAndBuild());
		await send(
			page,
			"Add a line to the Dockerfile of hello, then build the image",
		);
		const edit = approvalCard(page);
		await expect(edit).toBeVisible();
		// the read before it asked nothing: the first card is the edit's, drawn as a diff
		await expect(edit.locator(".asst-fd")).toContainText("Dockerfile");
		await expect(edit.locator(".asst-fd")).toContainText(
			`image project ${IMAGE_PROJECT}`,
		);
		await expect(edit.locator(".dkr-dl2.is-add code")).toContainText(
			DOCKERFILE_EDIT,
		);
		await expect(edit.locator(".dkr-dl2.is-del")).toHaveCount(0);
		// nothing is written before the owner answers
		expect(
			readFileSync(join(images(server), "Dockerfile"), "utf8"),
		).not.toContain(DOCKERFILE_EDIT);
		await allow(page).click();
		await expect(page.locator(".asst-ap.is-done").first()).toContainText("Ran");
		await expect(approvalCard(page)).toBeVisible();
		await allow(page).click();
		await expect(page.getByText("The build is queued.")).toBeVisible(LONG);
		expect(readFileSync(join(images(server), "Dockerfile"), "utf8")).toContain(
			DOCKERFILE_EDIT,
		);

		// 2. Build #2 exists and is the latest.
		await expect
			.poll(
				() =>
					query<{ state: string }>(
						server,
						"select state from image_build where number = 2",
					)[0]?.state,
				LONG,
			)
			.toBe("succeeded");
		const jobId = query<{ job_id: string }>(
			server,
			"select job_id from image_build where number = 2",
		)[0]?.job_id;
		expect(jobId).toBeTruthy();

		// 3. The existing tools, in the same chat (still in Ask): the job is looked at (a read), the stack is deployed (a card).
		fake.script(deployAfterBuild(jobId as string));
		await send(page, "Now deploy the stack");
		await expect(approvalCard(page)).toBeVisible(LONG);
		await allow(page).click();
		await expect(
			page.getByText(`Deployed ${FILES_STACK} with the new image.`),
		).toBeVisible(LONG);
		expect(
			query<{ deployed_rev: number }>(
				server,
				`select deployed_rev from stack where name = '${FILES_STACK}'`,
			)[0]?.deployed_rev,
		).toBe(2);

		// Build #2 is the latest, and the stack runs it.
		await page.goto(`/docker/images/${IMAGE_PROJECT}/builds`);
		await expect(
			page
				.getByRole("row", { name: /#2\b/ })
				.getByText("latest", { exact: true }),
		).toBeVisible();
		await expect(page.getByText(/stack runs an older build/)).toHaveCount(0);

		// 4. The Files rows of the save are the Assistant's, with paths and no contents.
		const rows = query<{
			actor: string;
			action: string;
			target: string;
			detail: string | null;
		}>(
			server,
			"select actor, action, target, detail from audit where action like 'files.%' order by id",
		);
		expect(rows.map((r) => [r.actor, r.action])).toEqual([
			["assistant", "files.write"],
		]);
		expect(rows[0]?.target).toBe(
			`/srv/stacks/.images/${IMAGE_PROJECT}/Dockerfile`,
		);
		expect(JSON.stringify(rows)).not.toContain(DOCKERFILE_EDIT);
		clean(fake);
	});

	test("in Normal: an edit runs without a card, a delete asks, and Deny leaves the file", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(180_000);
		await firstRunSetup(page, server);
		await createProject(page, server);
		await openChat(page, "Normal");

		fake.script(writeEditDelete());
		await send(page, "Make a notes file, then remove it");
		// the write and the edit ran; the first card is the delete's, with the path
		const card = approvalCard(page);
		await expect(card).toBeVisible(LONG);
		await expect(card.locator(".asst-fd")).toContainText("notes.txt");
		await expect(card.locator(".asst-fd")).toContainText(
			`image project ${IMAGE_PROJECT}`,
		);
		expect(readFileSync(join(images(server), "notes.txt"), "utf8")).toBe(
			"one\nthree\n",
		);
		await deny(page).click();
		await expect(page.getByText("Left the notes alone.")).toBeVisible(LONG);
		await expect(page.locator(".asst-ap.is-done")).toContainText("Denied");
		expect(readFileSync(join(images(server), "notes.txt"), "utf8")).toBe(
			"one\nthree\n",
		);
		const rows = query<{ actor: string; action: string }>(
			server,
			"select actor, action from audit where action like 'files.%' order by id",
		);
		expect(rows.map((r) => [r.actor, r.action])).toEqual([
			["assistant", "files.create"],
			["assistant", "files.write"],
			["assistant", "files.write"],
		]);
		clean(fake);
	});

	test("the compose file of a stack is not changed by a file tool", async ({
		page,
		server,
		fake,
	}) => {
		test.setTimeout(180_000);
		await firstRunSetup(page, server);
		await createStack(page);
		const compose = join(stacks(server), FILES_STACK, "compose.yaml");
		const before = readFileSync(compose, "utf8");
		await openChat(page, "Normal");

		fake.script(composeWrite());
		await send(page, "Rewrite the compose file of web with a file tool");
		await expect(
			page.getByText(
				"The compose file is not mine to change with a file tool.",
			),
		).toBeVisible(LONG);
		// the refusal went back to the model, and nothing was written
		expect(JSON.stringify(fake.requests()[1]?.body)).toContain(
			"compose.yaml is owned by the stack_update tool",
		);
		expect(readFileSync(compose, "utf8")).toBe(before);
		expect(
			query(server, "select action from audit where action like 'files.%'"),
		).toEqual([]);
		await expect(page.getByText("Needs your approval")).toHaveCount(0);
		clean(fake);
	});
});

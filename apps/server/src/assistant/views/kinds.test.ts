// Every tool of the real registry, all 101 that run here and the two of the provider: which card it has, which may hand a
// view more than its text, and that no view holds a word its text did not.
import type { ResultKind } from "@neo/shared";
import { describe, expect, test } from "vitest";
import { buildView } from "./index.js";
import { said } from "./size.js";
import { everyTool } from "./test-support.js";

const KINDS: Record<ResultKind, string[]> = {
	command: ["container_exec", "host_shell", "machine_exec"],
	read: [
		"agent_files_read",
		"files_read",
		"machine_file_read",
		"memory_page_read",
		"notes_read",
	],
	change: [
		"agent_files_write",
		"files_edit",
		"files_write",
		"machine_file_write",
		"memory_page_write",
		"notes_create",
		"notes_edit",
		"stack_update",
	],
	find: ["files_grep", "memory_search", "notes_search"],
	list: [
		"activity_query",
		"agent_files_list",
		"app_list",
		"attention_list",
		"containers_list",
		"disk_usage",
		"files_list",
		"files_status",
		"image_projects_list",
		"images_list",
		"iso_list",
		"jobs_list",
		"lan_devices_list",
		"machines_list",
		"memory_timeline",
		"networks_list",
		"stacks_list",
		"volumes_list",
	],
	job: [
		"app_create",
		"app_release",
		"image_build",
		"image_pull",
		"iso_fetch",
		"machine_create",
		"machine_disk_move",
		"machine_move",
		"stack_data_move",
		"stack_deploy",
		"stack_power",
	],
	log: ["container_logs", "machine_logs", "stack_logs"],
	// the screen is its own card; the changes of Memory keep what was said to them to themselves
	none: [
		"computer",
		"machine_wait",
		"memory_correct",
		"memory_delete",
		"memory_remember",
	],
	// the provider's search is no tool of the registry: its view is built where its result is stored (`messages.ts`)
	web: [],
	pairs: [
		"agent_files_delete",
		"app_request",
		"app_signin_on",
		"app_undo",
		"backups_status",
		"container_power",
		"custom_app_add",
		"custom_app_edit",
		"custom_app_remove",
		"desktop_layout_set",
		"desktop_prefs_set",
		"files_delete",
		"files_extract",
		"files_mkdir",
		"files_move",
		"host_status",
		"image_project_create",
		"image_prune",
		"image_use_build",
		"job_get",
		"lan_device_wake",
		"machine_delete",
		"machine_disk_expand",
		"machine_get",
		"machine_hardware_set",
		"machine_move_check",
		"machine_power",
		"machine_use",
		"memory_forget",
		"memory_page_delete",
		"memory_project",
		"memory_read",
		"notes_delete",
		"publishing_get",
		"publishing_set",
		"settings_get",
		"snapshot_create",
		"snapshot_delete",
		"snapshot_revert",
		"stack_create",
		"stack_delete",
		"stack_get",
		"stack_rollback",
		"volume_create",
		"volume_delete",
		"volume_prune",
		"web_access",
	],
};

/** A text with a line of every shape the tools write. */
const TEXT = [
	"Exit code: 0",
	"stdout:",
	"2 lines:",
	"10:00:00 web | up",
	"web01 | running | debian | 2 vCPU | 4096 MiB | disk 40.0 GiB | ip 192.168.1.20",
	"paperless: running, 3/3 containers up, source inline, last deploy never",
	"web-1 [0123456789ab] running, stack web, image nginx:1.27, memory 20.1 MB",
	'n1 page "Trouble log" in Home lab',
	"compose.yaml:8: services:",
	"- /srv/stacks/web/: 1.2 GiB",
	"- a.txt",
	"data/",
	"Name: web",
	"## Compose",
	"2\tservices:",
	"stderr: (empty)",
	"warn: Pool is filling. 92 % is used.",
	"2026-01-01T00:00:00.000Z info machine: started",
	"2026-01-01 10:00 fact: a thing",
].join("\n");

/** Words a view says itself: the headings of the tables, and the one mark of a folder a service holds. */
const FIXED = new Set([
	"",
	"live data",
	"Address",
	"By",
	"CPU",
	"Changed",
	"Containers",
	"Detail",
	"Details",
	"Disk",
	"Driver",
	"Entry",
	"File",
	"Image",
	"Job",
	"Kind",
	"Last deploy",
	"Level",
	"MAC",
	"Maker",
	"Memory",
	"Message",
	"Name",
	"Note",
	"Path",
	"Progress",
	"Route",
	"Size",
	"Stack",
	"State",
	"Subnet",
	"Target",
	"Time",
	"Use",
	"Used by",
	"What",
]);

function words(value: unknown, key?: string): string[] {
	if (typeof value === "string")
		return ["kind", "state", "type", "end"].includes(key ?? "") ? [] : [value];
	if (Array.isArray(value)) return value.flatMap((item) => words(item));
	if (typeof value === "object" && value !== null)
		return Object.entries(value).flatMap(([k, v]) => words(v, k));
	return [];
}

describe("the cards of the tools", () => {
	const tools = everyTool();

	test("every tool of the registry is here, each with the card of the table", () => {
		const names = tools.map((tool) => tool.name);
		expect(names).toHaveLength(103);
		expect(
			Object.fromEntries(tools.map((tool) => [tool.name, tool.shows])),
		).toEqual(
			Object.fromEntries(
				Object.entries(KINDS).flatMap(([kind, of]) =>
					of.map((name) => [name, kind]),
				),
			),
		);
	});

	test("a view holds no word its result's text did not", () => {
		let made = 0;
		for (const tool of tools) {
			const view = buildView(tool.shows ?? "none", tool.name, TEXT);
			if (!view) continue;
			made++;
			for (const word of words(view))
				expect(
					FIXED.has(word) || TEXT.includes(word) || said(TEXT).includes(word),
					`${tool.name}: ${word}`,
				).toBe(true);
		}
		// all but the five without a card, the eight that need their facts and the list that answers in JSON
		expect(made).toBeGreaterThanOrEqual(87);
	});
});

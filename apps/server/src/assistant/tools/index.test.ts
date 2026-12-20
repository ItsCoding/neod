import { asSchema } from "ai";
import { describe, expect, test } from "vitest";
import { createRegistry, registerToolModules } from "../registry.js";
import { toolModules } from "./index.js";

describe("the registered tool modules", () => {
	test("register together without a name clash and include the notes and settings tools", () => {
		const registry = createRegistry();
		registerToolModules(registry, {}, toolModules);
		const names = registry.tools().map((tool) => tool.name);
		for (const name of [
			"notes_search",
			"notes_read",
			"notes_create",
			"notes_edit",
			"notes_delete",
			"settings_get",
			"desktop_prefs_set",
			"desktop_layout_set",
			"custom_app_add",
			"custom_app_edit",
			"custom_app_remove",
			"publishing_get",
			"publishing_set",
			"files_list",
			"files_read",
			"files_grep",
			"files_status",
			"files_write",
			"files_edit",
			"files_mkdir",
			"files_move",
			"files_delete",
			"files_extract",
			"image_projects_list",
			"image_project_create",
			"image_build",
			"image_use_build",
			"disk_usage",
			"lan_devices_list",
			"lan_device_wake",
		])
			expect(names).toContain(name);
		expect(new Set(names).size).toBe(names.length);
	});

	// The Anthropic API refuses a request when any tool's input_schema has no `type: "object"` (HTTP 400, "tools.0.custom.input_schema.type:
	// Field required"). A top-level union serializes to `anyOf` without one, so no tool's input may be a bare union.
	test("every tool's input is a JSON object schema at the top level", () => {
		const registry = createRegistry();
		registerToolModules(registry, {}, toolModules);
		const bad = registry
			.tools()
			.filter((tool) => !tool.providerTool)
			.filter((tool) => {
				const schema = asSchema(tool.input).jsonSchema as { type?: unknown };
				return schema.type !== "object";
			})
			.map((tool) => tool.name);
		expect(bad).toEqual([]);
	});
});

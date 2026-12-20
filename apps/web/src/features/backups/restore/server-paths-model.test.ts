import type { ItemConfig } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { item } from "../test-fixtures";
import {
	changePathLabel,
	copyText,
	initialDraft,
	inPlaceBlocker,
	inPlaceText,
	inPlaceWarning,
	whereWords,
} from "./model";

// What a restore of picked files to another server says and allows (B8): the words describe what the server does.

const folders = item({ kind: "server-folders", name: "coolify" });
const foldersConfig = (excludes: string[] = []): ItemConfig => ({
	kind: "server-folders",
	paths: ["/data/coolify", "/usr/share/app"],
	excludes,
});
const picked = (...paths: string[]) => ({ kind: "paths" as const, paths });

describe("picked files go back to the server", () => {
	it("a copy: each picked file or folder lands next to its original, with who owns it", () => {
		const text = copyText(folders, picked("/mirror/data/coolify/a.txt"));
		expect(text).toMatch(/each picked file or folder/);
		expect(text).toMatch(/<path>\.neo-restored-<date>/);
		expect(text).toMatch(/root or passwordless sudo/);
		expect(text).toMatch(/SSH user/);
		expect(copyText(folders, { kind: "whole" })).toMatch(
			/each folder is written/,
		);
	});

	it("in place: each picked file is renamed aside first and the project stops only for a project", () => {
		const text = inPlaceText(folders, picked("/mirror/data/coolify/a.txt"));
		expect(text).toMatch(/each picked file or folder is first renamed/i);
		expect(text).toMatch(/neo-before-restore/);
		expect(text).not.toMatch(/project is stopped/);
		const project = item({ kind: "server-project", name: "authentik" });
		expect(inPlaceText(project, picked("/mirror/opt/authentik/x"))).toMatch(
			/project is stopped first/,
		);
		expect(
			inPlaceWarning(folders, "Mon", picked("/mirror/data/coolify/a.txt")).text,
		).toMatch(/each picked file or folder/i);
	});

	it("in place is judged by the picked paths, not by the item's other folders", () => {
		// /usr/share/app is a system folder of the item, but a file picked in /data/coolify is not
		expect(
			inPlaceBlocker(
				folders,
				foldersConfig(),
				picked("/mirror/data/coolify/a.txt"),
			),
		).toBeNull();
		expect(
			inPlaceBlocker(
				folders,
				foldersConfig(),
				picked("/mirror/usr/share/app/c"),
			),
		).toMatch(/\/usr\/share\/app\/c/);
		expect(
			inPlaceBlocker(
				folders,
				foldersConfig(["*.tmp"]),
				picked("/mirror/data/coolify/a.txt"),
			),
		).toMatch(/exclude patterns/);
	});

	it("says where it goes: the picked files, not the folders", () => {
		const draft = {
			...initialDraft(folders, { paths: ["/mirror/data/coolify/a.txt"] }),
			mode: "copy" as const,
		};
		expect(whereWords(folders, draft)).toMatch(/picked/);
	});
});

describe("changes of a server's backup", () => {
	it("are named by their place on the server, not by the copy's folder", () => {
		expect(changePathLabel(folders, "/mirror/data/coolify/a.txt")).toBe(
			"/data/coolify/a.txt",
		);
		expect(changePathLabel(folders, "/dumps/db.sql.gz")).toBe(
			"Database dump db.sql.gz",
		);
		expect(changePathLabel(item({ kind: "stack" }), "/data/vol/a")).toBe(
			"/data/vol/a",
		);
	});
});

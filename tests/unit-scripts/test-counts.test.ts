import { describe, expect, test } from "vitest";
import {
	areaOfE2eSpec,
	areaOfWebTest,
	countByArea,
	regressions,
} from "../../scripts/test-count-areas.mjs";

type Counts = {
	web: Record<string, number>;
	e2e: { desktop: Record<string, number>; phone: Record<string, number> };
};

describe("areaOfWebTest", () => {
	test.each([
		["features/home/HomePage.test.tsx", "home"],
		["features/machines/MachinesPage.test.tsx", "machines"],
		["features/docker/stacks/StackPage.test.tsx", "docker"],
		["features/terminal/Workspace.test.tsx", "terminal"],
		["features/files/FilesBrowser.test.tsx", "files"],
		["features/notes/NotesPage.test.tsx", "notes"],
		["features/activity/ActivityPage.test.tsx", "activity"],
		["features/processes/ProcessesTable.test.tsx", "activity"],
		["features/connectivity/Probe.test.tsx", "activity"],
		["features/maintenance/MaintenancePage.test.tsx", "maintenance"],
		["features/assistant/AssistantPage.test.tsx", "assistant"],
		["features/settings/SettingsPage.test.tsx", "settings"],
		["features/backups/BackupsPage.test.tsx", "settings"],
		["features/desktop/Dock.test.tsx", "shell"],
		["features/native/AppFrame.test.tsx", "shell"],
		["features/services/ServicesPage.test.tsx", "shell"],
		["features/auth/LoginForm.test.tsx", "auth"],
		["features/setup/SetupPage.test.tsx", "auth"],
		["components/shell/shell.test.tsx", "shell"],
		["components/ui/table.test.tsx", "ui"],
		["components/kit.test.tsx", "ui"],
		["routes/login.test.tsx", "auth"],
		["routes/setup.test.tsx", "auth"],
		["routes/desktop.test.tsx", "shell"],
		["lib/view.test.ts", "shell"],
		["lib/window.test.tsx", "shell"],
		["lib/theme.test.tsx", "lib"],
		["pages.test.tsx", "shell"],
		["page-routes.test.tsx", "shell"],
		["router.test.ts", "shell"],
		["test/render.test.tsx", "lib"],
		["main.test.tsx", "other"],
		["features/unknown/Thing.test.tsx", "other"],
	])("%s is in %s", (file, area) => {
		expect(areaOfWebTest(file)).toBe(area);
	});

	test("an absolute path under apps/web/src maps like the relative one", () => {
		expect(
			areaOfWebTest("/Users/user/repo/apps/web/src/features/docker/A.test.tsx"),
		).toBe("docker");
	});
});

describe("areaOfE2eSpec", () => {
	test.each([
		["activity.spec.ts", "activity"],
		["activity-network.spec.ts", "activity"],
		["hardware.spec.ts", "activity"],
		["connectivity.spec.ts", "activity"],
		["assistant.spec.ts", "assistant"],
		["assistant-files.spec.ts", "assistant"],
		["backups.spec.ts", "settings"],
		["settings-security.spec.ts", "settings"],
		["storage.spec.ts", "settings"],
		["network.spec.ts", "settings"],
		["web-address.spec.ts", "settings"],
		["machines.spec.ts", "machines"],
		["machines-wizard.spec.ts", "machines"],
		["console.spec.ts", "machines"],
		["iso.spec.ts", "machines"],
		["nas-iso.spec.ts", "machines"],
		["docker.spec.ts", "docker"],
		["docker-lists.spec.ts", "docker"],
		["image-projects.spec.ts", "docker"],
		["stack-files.spec.ts", "docker"],
		["files.spec.ts", "files"],
		["home.spec.ts", "home"],
		["maintenance.spec.ts", "maintenance"],
		["maintenance-vulns.spec.ts", "maintenance"],
		["notes.spec.ts", "notes"],
		["terminal.spec.ts", "terminal"],
		["desktop.spec.ts", "shell"],
		["desktop-services.spec.ts", "shell"],
		["layout.spec.ts", "shell"],
		["native-shell.spec.ts", "shell"],
		["login.spec.ts", "auth"],
		["csp.spec.ts", "auth"],
		["setup-names.spec.ts", "auth"],
		["something-else.spec.ts", "other"],
	])("%s is in %s", (file, area) => {
		expect(areaOfE2eSpec(file)).toBe(area);
	});

	test("a path with folders maps by its file name", () => {
		expect(areaOfE2eSpec("e2e/tests/files.spec.ts")).toBe("files");
	});
});

describe("countByArea", () => {
	test("counts one per entry, so duplicates add up", () => {
		const files = [
			"features/docker/A.test.tsx",
			"features/docker/A.test.tsx",
			"features/docker/A.test.tsx",
			"lib/theme.test.tsx",
		];
		expect(countByArea(files, areaOfWebTest)).toEqual({ docker: 3, lib: 1 });
	});

	test("an empty list is an empty record", () => {
		expect(countByArea([], areaOfWebTest)).toEqual({});
	});
});

const counts = (
	web: Record<string, number>,
	desktop: Record<string, number> = {},
	phone: Record<string, number> = {},
): Counts => ({ web, e2e: { desktop, phone } });

describe("regressions", () => {
	test("equal or higher counts are no regression", () => {
		expect(
			regressions(counts({ docker: 5, lib: 2 }), counts({ docker: 5, lib: 9 })),
		).toEqual([]);
	});

	test("a drop in one area of one scope is reported with its scope", () => {
		expect(
			regressions(
				counts({ docker: 5 }, { files: 4 }, { files: 4 }),
				counts({ docker: 5 }, { files: 3 }, { files: 4 }),
			),
		).toEqual([{ scope: "e2e desktop", area: "files", before: 4, after: 3 }]);
	});

	test("a new area in after is not a drop", () => {
		expect(
			regressions(counts({ docker: 1 }), counts({ docker: 1, other: 4 })),
		).toEqual([]);
	});

	test("an area missing in after is a drop to 0", () => {
		expect(
			regressions(counts({ docker: 1, lib: 3 }), counts({ lib: 3 })),
		).toEqual([{ scope: "web", area: "docker", before: 1, after: 0 }]);
	});

	test("the total of a real run (which also holds the generated tests the listing misses) must not go down", () => {
		expect(
			regressions(
				{ ...counts({ a: 1 }), run: { web: 3462 } },
				{ ...counts({ a: 1 }), run: { web: 3461 } },
			),
		).toEqual([
			{ scope: "web run total", area: "all", before: 3462, after: 3461 },
		]);
	});

	test("a higher run total, or a side without one, is no regression", () => {
		const before = { ...counts({ a: 1 }), run: { web: 10 } };
		expect(
			regressions(before, { ...counts({ a: 1 }), run: { web: 12 } }),
		).toEqual([]);
		expect(regressions(before, counts({ a: 1 }))).toEqual([]);
		expect(
			regressions(counts({ a: 1 }), { ...counts({ a: 1 }), run: { web: 1 } }),
		).toEqual([]);
	});

	test("every scope is compared", () => {
		expect(
			regressions(
				counts({ a: 2 }, { b: 2 }, { c: 2 }),
				counts({ a: 1 }, { b: 1 }, { c: 1 }),
			).map((r) => r.scope),
		).toEqual(["web", "e2e desktop", "e2e phone"]);
	});
});

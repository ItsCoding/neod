import { describe, expect, test } from "vitest";
import {
	JobId,
	JobIdInput,
	JobKind,
	JobListInput,
	JobState,
	JobView,
} from "./jobs.js";

describe("JobId", () => {
	test("accepts 12 lowercase alphanumerics", () => {
		expect(JobId.safeParse("abcdef012345").success).toBe(true);
	});
	test.each([
		"abcdef01234",
		"abcdef0123456",
		"ABCDEF012345",
		"abcdef01234/",
		"../abcdefghij",
	])("rejects %j", (v) => {
		expect(JobId.safeParse(v).success).toBe(false);
	});
});

describe("job enums", () => {
	test("kinds and states", () => {
		expect(JobKind.options).toEqual([
			"machine.create",
			"iso.upload",
			"iso.download",
			"disk.export",
			"image.from-disk",
			"vm.backup",
			"vm.backup.verify",
			"vm.restore",
			"machine.move",
			"machine.moveback",
			"machine.disk-move",
			"vm.backup.prune",
			"vm.backup.folder",
			"vm.export.remove",
			"catalog.refresh",
			"stack.deploy",
			"stack.action",
			"stack.delete",
			"stack.data-move",
			"stack.data-delete",
			"stack.apply",
			"image.pull",
			"image.update",
			"image.build",
			"volume.backup",
			"volume.restore",
			"dump.restore",
			"folder.backup",
			"folder.restore",
			"server.backup",
			"server.restore",
			"files.restore",
			"neo.backup",
			"neo.restore",
			"backup.maintain",
			"maintenance.vm.upgrade",
			"vuln.scan",
			"vuln.db.update",
			"vuln.image.check",
			"changelog.run",
			"geoip.update",
			"autoupdate.run",
			"disk.scan",
			"preboot.refresh",
			"system-move.erase",
			"disk.attach",
			"docker.images-move",
			"media.scan",
			"media.tv-version",
			"media.tidy",
			"app.archive",
			"memory.move",
			"icloud.sync",
			"icloud.test",
			"icloud.folder",
			"icloud.move",
			"takeout.folder",
			"takeout.survey",
			"takeout.import",
			"takeout.audit",
			"takeout.plan",
			"takeout.apply",
			"takeout.undo",
			"takeout.close",
			"takeout.duplicates",
			"takeout.move",
			"catalog.folder",
		]);
		expect(JobState.options).toEqual([
			"queued",
			"running",
			"succeeded",
			"failed",
			"interrupted",
			"cancelled",
		]);
	});
});

describe("JobView", () => {
	const view = {
		id: "abcdef012345",
		kind: "machine.create",
		state: "running",
		progress: 40,
		message: "Copying the disk",
		steps: [{ label: "Create disk", state: "done" }],
		target: "dev-box",
		createdAt: 1,
		updatedAt: 2,
		result: null,
	};
	test("accepts a running job, a null progress and a result", () => {
		expect(JobView.safeParse(view).success).toBe(true);
		expect(JobView.safeParse({ ...view, progress: null }).success).toBe(true);
		expect(
			JobView.safeParse({ ...view, result: { name: "dev-box" } }).success,
		).toBe(true);
	});
	test("progress stays within 0-100", () => {
		expect(JobView.safeParse({ ...view, progress: 101 }).success).toBe(false);
		expect(JobView.safeParse({ ...view, progress: -1 }).success).toBe(false);
	});
});

describe("job inputs", () => {
	test("JobIdInput needs a valid id", () => {
		expect(JobIdInput.safeParse({ id: "abcdef012345" }).success).toBe(true);
		expect(JobIdInput.safeParse({ id: "x" }).success).toBe(false);
	});
	test("JobListInput filters are optional", () => {
		expect(JobListInput.safeParse({}).success).toBe(true);
		expect(
			JobListInput.safeParse({ active: true, kind: "iso.upload" }).success,
		).toBe(true);
		expect(JobListInput.safeParse({ kind: "nope" }).success).toBe(false);
	});
});

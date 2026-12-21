import {
	DEFAULT_BACKUP_FOLDER,
	DEFAULT_DOCKER_BACKUP_FOLDER,
	EMPTY_STORAGE_LAYOUT,
	StorageLayout,
} from "@neo/shared";
import { describe, expect, test } from "vitest";
import { defaultTarget } from "../backups/docker/settings.js";
import {
	backupFolderCandidates,
	defaultBackupFolder,
	defaultBackupTarget,
} from "./defaults.js";

const layout = StorageLayout.parse({
	...EMPTY_STORAGE_LAYOUT,
	neoShare: "nas",
	boxFolders: { local: "neo-host", "box-0a1b2c3d": "second" },
});

describe("defaults without a layout stay as they were", () => {
	test("no target, the legacy folders", () => {
		expect(defaultBackupTarget(EMPTY_STORAGE_LAYOUT, "vms")).toBeNull();
		expect(defaultBackupTarget(EMPTY_STORAGE_LAYOUT, "docker")).toBeNull();
		expect(defaultBackupFolder(EMPTY_STORAGE_LAYOUT, "vms", "nas")).toBe(
			DEFAULT_BACKUP_FOLDER,
		);
		expect(defaultBackupFolder(EMPTY_STORAGE_LAYOUT, "docker", "nas")).toBe(
			DEFAULT_DOCKER_BACKUP_FOLDER,
		);
		expect(DEFAULT_BACKUP_FOLDER).toBe("neo-backups/vms");
		expect(DEFAULT_DOCKER_BACKUP_FOLDER).toBe("neo-backups/docker");
	});
	test("a neo share without a folder for the box is no layout either", () => {
		const noBox = StorageLayout.parse({
			...EMPTY_STORAGE_LAYOUT,
			neoShare: "nas",
		});
		expect(defaultBackupTarget(noBox, "vms")).toBeNull();
	});
	test("candidates are the legacy folder only", () => {
		expect(backupFolderCandidates(null, "docker")).toEqual([
			"neo-backups/docker",
		]);
		expect(backupFolderCandidates(EMPTY_STORAGE_LAYOUT, "docker")).toEqual([
			"neo-backups/docker",
		]);
	});
});

describe("defaults with a neo share and a box folder", () => {
	test("VM and Docker backups default to the box's folder on neod's share", () => {
		expect(defaultBackupTarget(layout, "vms")).toEqual({
			mount: "nas",
			folder: "neo-host/backups/vms",
		});
		expect(defaultBackupTarget(layout, "docker")).toEqual({
			mount: "nas",
			folder: "neo-host/backups/docker",
		});
	});
	test("another box uses its own folder", () => {
		expect(defaultBackupTarget(layout, "vms", "box-0a1b2c3d")).toEqual({
			mount: "nas",
			folder: "second/backups/vms",
		});
	});
	test("a share the owner picked gets the box folder only when it is neod's share", () => {
		expect(defaultBackupFolder(layout, "docker", "nas")).toBe(
			"neo-host/backups/docker",
		);
		expect(defaultBackupFolder(layout, "docker", "private")).toBe(
			"neo-backups/docker",
		);
	});
	test("candidates: the new folder first, then the legacy one", () => {
		expect(backupFolderCandidates(layout, "docker")).toEqual([
			"neo-host/backups/docker",
			"neo-backups/docker",
		]);
	});
});

describe("the Docker backup target offered for a share", () => {
	test("legacy without a layout, the box's folder on neod's share with one", () => {
		expect(defaultTarget("nas")).toEqual({
			mount: "nas",
			folder: "neo-backups/docker",
		});
		expect(defaultTarget("nas", EMPTY_STORAGE_LAYOUT)).toEqual({
			mount: "nas",
			folder: "neo-backups/docker",
		});
		expect(defaultTarget("nas", layout)).toEqual({
			mount: "nas",
			folder: "neo-host/backups/docker",
		});
		expect(defaultTarget("private", layout).folder).toBe("neo-backups/docker");
	});
});

import type { Container } from "@neo/shared";
import { describe, expect, it } from "vitest";
import { formatDateTime } from "@/lib/format";
import {
	containerBadge,
	containerLogsHref,
	formatAgo,
	formatCpu,
	formatDuration,
	formatSize,
	formatUp,
	formatVolumeSize,
	formatWhen,
	hostOf,
	isProblem,
	needsAttention,
	stackHref,
	stateBadge,
} from "./format";
import { IMMICH, JELLYFIN, stack, TRACKER } from "./test-fixtures";

const MB = 1e6;

describe("sizes", () => {
	it("formats decimal units", () => {
		expect(formatSize(null)).toBe("—");
		expect(formatSize(512)).toBe("512 B");
		expect(formatSize(340 * MB)).toBe("340 MB");
		expect(formatSize(1.2 * 1000 * MB)).toBe("1.2 GB");
	});

	it("says < 20 MB for tiny volumes", () => {
		expect(formatVolumeSize(5 * MB)).toBe("< 20 MB");
		expect(formatVolumeSize(null)).toBe("—");
		expect(formatVolumeSize(200 * MB)).toBe("200 MB");
	});
});

describe("times", () => {
	const now = Date.UTC(2026, 10, 4, 12, 0);

	it("formats a moment through the one date formatter, in the host zone", () => {
		const at = Date.UTC(2026, 10, 3, 23, 30);
		expect(formatWhen(at, now, "UTC")).toBe(formatDateTime(at, "UTC"));
		expect(formatWhen(at, now, "UTC")).toMatch(/2026/);
		// 23:30 UTC is already the next day in Berlin.
		expect(formatWhen(at, now, "Europe/Berlin")).toBe(
			formatDateTime(at, "Europe/Berlin"),
		);
		expect(formatWhen(at, now, "Europe/Berlin")).not.toBe(
			formatWhen(at, now, "UTC"),
		);
	});

	it("formats ages, uptimes and durations", () => {
		expect(formatAgo(now - 20_000, now)).toBe("just now");
		expect(formatAgo(now - 5 * 60_000, now)).toBe("5 min ago");
		expect(formatAgo(now - 3 * 3_600_000, now)).toBe("3 h ago");
		expect(formatAgo(now - 4 * 86_400_000, now)).toBe("4 d ago");
		expect(formatUp(null, now)).toBeNull();
		expect(formatUp(now - 30_000, now)).toBe("<1 m");
		expect(formatUp(now - 125 * 60_000, now)).toBe("2 h");
		expect(formatDuration(null)).toBe("-");
		expect(formatDuration(38_000)).toBe("38 s");
		expect(formatDuration(72_000)).toBe("1 m 12 s");
	});
});

describe("stacks", () => {
	it("badges every state", () => {
		expect(stateBadge("crashloop")).toEqual({
			kind: "error",
			label: "Crash loop",
		});
		expect(stateBadge("running").label).toBe("Running");
		expect(stateBadge("waiting-nas").kind).toBe("warn");
	});

	it("needs attention for crash loops, partial, NAS waits and pending approvals", () => {
		expect(needsAttention(TRACKER)).toBe(true);
		expect(needsAttention(stack({ name: "a1", state: "partial" }))).toBe(true);
		expect(needsAttention(stack({ name: "a2", pendingApproval: true }))).toBe(
			true,
		);
		expect(needsAttention(JELLYFIN)).toBe(false);
		expect(needsAttention(IMMICH)).toBe(false);
	});

	it("builds hrefs and host names", () => {
		expect(stackHref("jellyfin")).toBe("/docker/jellyfin");
		expect(stackHref("jellyfin", "overview")).toBe("/docker/jellyfin");
		expect(stackHref("jellyfin", "logs")).toBe("/docker/jellyfin/logs");
		expect(containerLogsHref("abc123def456")).toBe(
			"/docker/containers/abc123def456/logs",
		);
		expect(hostOf("https://a.lab.example.org")).toBe("a.lab.example.org");
		expect(formatCpu(0.4)).toBe("<1%");
		expect(formatCpu(12.34)).toBe("12.3%");
		expect(formatCpu(null)).toBe("-");
	});
});

describe("containers", () => {
	const container = (c: Partial<Container>) => c as Container;

	it("badges states and exit codes", () => {
		expect(containerBadge(container({ state: "running" })).label).toBe(
			"Running",
		);
		expect(
			containerBadge(container({ state: "exited", exitCode: 0 })).label,
		).toBe("Stopped");
		expect(
			containerBadge(container({ state: "exited", exitCode: 137 })).label,
		).toBe("Exited (137)");
		expect(containerBadge(container({ state: "restarting" })).kind).toBe(
			"error",
		);
	});

	it("calls restarting, unhealthy and failed containers problems", () => {
		expect(isProblem(container({ state: "restarting" }))).toBe(true);
		expect(
			isProblem(container({ state: "running", health: "unhealthy" })),
		).toBe(true);
		expect(isProblem(container({ state: "exited", exitCode: 1 }))).toBe(true);
		expect(isProblem(container({ state: "exited", exitCode: 0 }))).toBe(false);
		expect(isProblem(container({ state: "running", health: "healthy" }))).toBe(
			false,
		);
	});
});

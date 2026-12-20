import { formatBytes } from "@/lib/format";

/** A failed job's error in words an owner can act on, with the raw text kept behind "Details". */
export type JobErrorText = { summary: string; details: string | null };

const ERRNO: { test: RegExp; summary: (m: RegExpMatchArray) => string }[] = [
	{
		test: /ENOENT[^']*'([^']+)'/,
		summary: (m) =>
			`A folder or file that neod needs is missing on the host: ${m[1]}.`,
	},
	{
		test: /ENOENT/,
		summary: () => "A folder or file that neod needs is missing on the host.",
	},
	{
		test: /(?:EACCES|EPERM)[^']*'([^']+)'/,
		summary: (m) => `neod is not allowed to write ${m[1]}.`,
	},
	{
		test: /EACCES|EPERM/,
		summary: () => "neod is not allowed to change something it needs.",
	},
	{
		test: /ENOSPC/,
		summary: () =>
			"The host is out of disk space. Free some space and try again.",
	},
	{
		test: /EROFS/,
		summary: () => "The folder is read-only. Check the disk or share it is on.",
	},
	{
		test: /EEXIST/,
		summary: () => "Something with that name already exists on the host.",
	},
	{
		test: /EADDRINUSE/,
		summary: () => "A port that is needed is already in use on the host.",
	},
	{
		test: /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ENETUNREACH/,
		summary: () =>
			"The host could not reach the address it needs. Check the internet connection and try again.",
	},
];

/**
 * Maps a raw job error ("ENOENT: no such file or directory, mkdir '/srv/stacks/jellyfin'") to a sentence. The raw text is kept
 * in `details` when the sentence is not the text itself, so nothing is lost.
 */
export function describeJobError(
	message: string | null | undefined,
): JobErrorText | null {
	const raw = (message ?? "").trim();
	if (raw === "") return null;
	for (const { test, summary } of ERRNO) {
		const match = raw.match(test);
		if (match) return { summary: summary(match), details: raw };
	}
	return { summary: raw, details: null };
}

export type LayerProgress = {
	/** Layers the pull talks about. */
	layers: number;
	/** Layers that are complete (pulled, or already on the host). */
	done: number;
	/** Bytes downloaded so far, null when the lines carry no sizes. */
	bytes: number | null;
};

const LAYER_LINE = /^([0-9a-f]{6,64}):\s+(.+)$/i;
const SIZE =
	/(\d+(?:\.\d+)?)\s*([kKMGT]?B)\s*\/\s*(\d+(?:\.\d+)?)\s*([kKMGT]?B)/;
const UNIT: Record<string, number> = {
	B: 1,
	KB: 1e3,
	MB: 1e6,
	GB: 1e9,
	TB: 1e12,
};
const toBytes = (n: string, unit: string) =>
	Number(n) * (UNIT[unit.toUpperCase()] ?? 1);

/**
 * Reads `docker pull` output into a layer count (design rule 6: a determinate bar when the size is known). Null when the log has
 * no layer lines (a local image, or the pull has not started).
 */
export function parseLayerProgress(
	lines: readonly string[],
): LayerProgress | null {
	const layers = new Map<
		string,
		{ done: boolean; downloaded: number | null }
	>();
	for (const line of lines) {
		const match = line.match(LAYER_LINE);
		if (!match) continue;
		const id = match[1] as string;
		const status = match[2] as string;
		const layer = layers.get(id) ?? { done: false, downloaded: null };
		if (/^(Pull complete|Already exists)/i.test(status)) layer.done = true;
		const size = status.match(SIZE);
		if (/^Downloading/i.test(status) && size)
			layer.downloaded = toBytes(size[1] as string, size[2] as string);
		if (
			/^(Download complete|Verifying Checksum|Extracting|Pull complete)/i.test(
				status,
			) &&
			size
		)
			layer.downloaded = toBytes(size[3] as string, size[4] as string);
		layers.set(id, layer);
	}
	if (layers.size === 0) return null;
	const sizes = [...layers.values()]
		.map((l) => l.downloaded)
		.filter((n): n is number => n !== null);
	return {
		layers: layers.size,
		done: [...layers.values()].filter((l) => l.done).length,
		bytes: sizes.length > 0 ? sizes.reduce((a, b) => a + b, 0) : null,
	};
}

/** "4 of 9 layers · 312 MB". */
export function layerCaption(progress: LayerProgress): string {
	const base = `${progress.done} of ${progress.layers} layer${progress.layers === 1 ? "" : "s"}`;
	return progress.bytes === null
		? base
		: `${base} · ${formatBytes(progress.bytes)}`;
}

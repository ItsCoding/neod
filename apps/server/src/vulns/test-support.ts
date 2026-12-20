import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Shared by the tests of the scan jobs: a stand-in for the Trivy binary, driven by files in a directory, and the real reports
// of the fixtures. Never imported by production code.

export const fixture = (name: string): string =>
	readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

export interface FakeTrivy {
	bin: string;
	dir: string;
	/** What each call looked like: `<subcommand> <last argument>` plus, for a rootfs, the files it saw. */
	calls(): string[];
	setVersion(dbDate: number | null, dbDownloadedAt?: number | null): void;
	setRootfs(text: string): void;
	setImage(text: string): void;
	/** What the next `image` and `rootfs` scans write to stderr (Trivy's log); empty by default. */
	setStderr(text: string): void;
}

/**
 * `--version` prints version.json; `rootfs` prints rootfs.json and logs the files of the folder it was given; `image` prints
 * image.json, except for an image id that contains `deaddead`, which fails like a scanner that fell over; `image` with
 * `--download-db-only` or `--download-java-db-only` just succeeds.
 */
export function makeFakeTrivy(dir: string): FakeTrivy {
	mkdirSync(dir, { recursive: true });
	const bin = join(dir, "trivy");
	const calls = join(dir, "calls.log");
	writeFileSync(calls, "");
	writeFileSync(
		bin,
		[
			"#!/bin/sh",
			`D=${dir}`,
			"for last; do :; done",
			'case "$1" in',
			'  --version) cat "$D/version.json" ;;',
			"  rootfs)",
			'    echo "rootfs $(find "$last" -type f | sed "s|^$last/||" | sort | tr "\\n" " ")" >> "$D/calls.log"',
			'    if [ -f "$D/stderr.txt" ]; then cat "$D/stderr.txt" >&2; fi',
			'    cat "$D/rootfs.json" ;;',
			"  image)",
			'    case "$*" in',
			'      *--download-db-only*|*--download-java-db-only*) echo "image $2" >> "$D/calls.log" ;;',
			'      *deaddead*) echo "image $last" >> "$D/calls.log"; echo "2026-11-22T00:00:00Z\\tFATAL\\tFatal error\\tboom" >&2; exit 1 ;;',
			'      *) echo "image $last" >> "$D/calls.log"; if [ -f "$D/stderr.txt" ]; then cat "$D/stderr.txt" >&2; fi; cat "$D/image.json" ;;',
			"    esac ;;",
			"esac",
			"",
		].join("\n"),
	);
	chmodSync(bin, 0o755);
	const fake: FakeTrivy = {
		bin,
		dir,
		calls: () => readFileSync(calls, "utf8").split("\n").filter(Boolean),
		setVersion(dbDate, dbDownloadedAt = dbDate) {
			writeFileSync(
				join(dir, "version.json"),
				JSON.stringify({
					Version: "0.76.2",
					...(dbDate === null
						? {}
						: {
								VulnerabilityDB: {
									Version: 2,
									UpdatedAt: new Date(dbDate).toISOString(),
									DownloadedAt: new Date(
										dbDownloadedAt ?? dbDate,
									).toISOString(),
								},
							}),
				}),
			);
		},
		setRootfs: (text) => writeFileSync(join(dir, "rootfs.json"), text),
		setImage: (text) => writeFileSync(join(dir, "image.json"), text),
		setStderr: (text) => writeFileSync(join(dir, "stderr.txt"), text),
	};
	fake.setRootfs(fixture("trivy-rootfs-debian13.json"));
	fake.setImage(fixture("trivy-image-alpine.json"));
	return fake;
}

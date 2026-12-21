import { NEO_RELEASE, type NeoUpdateState } from "@neo/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Field } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { useToast } from "@/components/ui/toast";
import {
	ConfirmCancelledError,
	useRetryAfterConfirm,
} from "@/features/auth/ConfirmDialog";
import { formatBytes } from "@/features/machines/format";
import { trpcClient } from "@/lib/trpc";
import { errorText } from "../format";
import { neoUpdateKey } from "./neoUpdateQueries";
import { useNeoUpload } from "./useNeoUpload";

type Part = "tarball" | "manifest" | "signature";

/** Which file of a release a picked file is, by its name: `.minisig2`, `.manifest.json`, `.tar.gz`. */
export function partOf(name: string): Part | null {
	const lower = name.toLowerCase();
	if (lower.endsWith(".minisig2")) return "signature";
	if (lower.endsWith(".json")) return "manifest";
	if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tarball";
	return null;
}

const PART_LABEL: Record<Part, string> = {
	tarball: "The build (.tar.gz)",
	manifest: "Its manifest (.manifest.json)",
	signature: "Its signature (.minisig2)",
};
const PARTS: readonly Part[] = ["tarball", "manifest", "signature"];
const MAX: Record<"manifest" | "signature", number> = {
	manifest: NEO_RELEASE.MANIFEST_MAX_BYTES,
	signature: NEO_RELEASE.SIGNATURE_MAX_BYTES,
};

function readText(file: File): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onload = () => resolve(String(reader.result ?? ""));
		reader.onerror = () => reject(new Error("The file could not be read"));
		reader.readAsText(file);
	});
}

type Picked = {
	tarball: File | null;
	manifest: { name: string; text: string } | null;
	signature: { name: string; text: string } | null;
};
const NONE: Picked = { tarball: null, manifest: null, signature: null };

/**
 * "Install a build file", folded away by default: a build that is not on GitHub (one built on the owner's machine, or a download
 * made elsewhere). All three files are needed, the build, its manifest and its signature, and the root helper checks the signature
 * against the keys this host trusts before anything is unpacked. There is no way to install a file that is not signed.
 */
export function ReleaseFileCard({ data }: { data: NeoUpdateState }) {
	const queryClient = useQueryClient();
	const retryAfterConfirm = useRetryAfterConfirm();
	const toast = useToast();
	const waiting = data.upload;
	const [open, setOpen] = useState(waiting !== null);
	const [picked, setPicked] = useState<Picked>(NONE);
	const [problem, setProblem] = useState<string>();
	const { start, reset, progress } = useNeoUpload({
		onFinished: () => {
			void queryClient.invalidateQueries({ queryKey: neoUpdateKey });
			setPicked(NONE);
		},
	});
	const busy = progress.phase === "uploading" || progress.phase === "checking";
	const file = picked.tarball;
	const matches = Boolean(
		waiting &&
			file &&
			waiting.fileName === file.name &&
			waiting.sizeBytes === file.size,
	);
	const complete = Boolean(file && picked.manifest && picked.signature);
	const pending = data.pending !== null;

	const choose = async (files: File[]) => {
		setProblem(undefined);
		if (progress.phase === "failed") reset();
		if (files.length === 0) return;
		const next: Picked = { ...picked };
		for (const item of files) {
			const part = partOf(item.name);
			if (part === null) {
				setProblem(`${item.name} is not part of a release.`);
				continue;
			}
			if (part === "tarball") {
				next.tarball = item;
				continue;
			}
			if (item.size > MAX[part]) {
				setProblem(`${item.name} is too large to be part of a release.`);
				continue;
			}
			try {
				next[part] = { name: item.name, text: await readText(item) };
			} catch (error) {
				setProblem(errorText(error));
			}
		}
		setPicked(next);
	};

	const discard = async () => {
		try {
			await retryAfterConfirm(() => trpcClient.neoUpdate.discard.mutate());
		} catch (error) {
			if (!(error instanceof ConfirmCancelledError))
				toast("Could not discard", { kind: "error", sub: errorText(error) });
			return;
		}
		reset();
		await queryClient.invalidateQueries({ queryKey: neoUpdateKey });
	};

	const name = (part: Part): string | null =>
		part === "tarball" ? (file?.name ?? null) : (picked[part]?.name ?? null);

	return (
		<Card
			title="Install a build file"
			subtitle="For a build that is not on GitHub, for example one built on the owner's machine. Only builds signed with a key this host trusts can be installed."
			actions={
				<Button
					size="sm"
					variant="ghost"
					aria-expanded={open}
					aria-label={
						open ? "Hide the build file form" : "Show the build file form"
					}
					aria-controls={open ? "neo-update-file-card" : undefined}
					onClick={() => setOpen(!open)}
				>
					{open ? "Hide" : "Show"}
				</Button>
			}
		>
			{open ? (
				<div id="neo-update-file-card" className="stack-16">
					{pending ? (
						<p className="muted t13">
							A release is uploaded and checked (above). Discard it to upload
							another.
						</p>
					) : (
						<>
							{waiting ? (
								<Banner
									kind="info"
									title={`An upload of ${waiting.fileName} is waiting`}
									action={
										<Button size="sm" onClick={() => void discard()}>
											Discard it
										</Button>
									}
								>
									{formatBytes(waiting.receivedBytes)} of{" "}
									{formatBytes(waiting.sizeBytes)} arrived. Pick the same files
									again to continue.
								</Banner>
							) : null}
							<Field
								label="Build files"
								htmlFor="neo-update-files"
								help={`Pick all three at once: neo-<version>-linux-<amd64 or arm64>.tar.gz (up to ${formatBytes(1024 ** 3)}), its .manifest.json and its .manifest.json.minisig2.`}
								error={problem}
							>
								<input
									id="neo-update-files"
									type="file"
									multiple
									accept=".gz,.tgz,.json,.minisig2,application/gzip,application/json"
									disabled={busy}
									onChange={(event) => {
										void choose(Array.from(event.target.files ?? []));
										event.target.value = "";
									}}
								/>
							</Field>
							<ul className="upd-parts" aria-label="Files picked">
								{PARTS.map((part) => (
									<li key={part} data-have={name(part) !== null}>
										<span>{PART_LABEL[part]}</span>
										<span className="mono t12">
											{name(part) ?? "not picked yet"}
										</span>
									</li>
								))}
							</ul>
							{progress.phase !== "idle" ? (
								<div aria-live="polite">
									{progress.phase === "failed" ? (
										<Banner kind="error" title="The upload did not finish">
											{progress.error}
										</Banner>
									) : (
										<Progress
											label={
												progress.phase === "checking"
													? "Checking the signature and the file"
													: matches
														? "Uploading (continued)"
														: "Uploading"
											}
											right={`${formatBytes(progress.sentBytes)} of ${formatBytes(progress.totalBytes)}`}
											value={progress.sentBytes}
											max={Math.max(1, progress.totalBytes)}
											indeterminate={progress.phase === "checking"}
										/>
									)}
								</div>
							) : null}
							<div className="row g8 wrap-f">
								<Button
									variant="primary"
									icon="upload"
									disabled={busy || !complete}
									loading={busy}
									onClick={() =>
										file &&
										picked.manifest &&
										picked.signature &&
										void start(
											file,
											picked.manifest.text,
											picked.signature.text,
											matches && waiting
												? {
														uploadId: waiting.uploadId,
														receivedBytes: waiting.receivedBytes,
													}
												: undefined,
										)
									}
								>
									{matches ? "Continue the upload" : "Upload and check"}
								</Button>
								{busy ? (
									<Button variant="ghost" onClick={reset}>
										Stop
									</Button>
								) : null}
							</div>
						</>
					)}
				</div>
			) : undefined}
		</Card>
	);
}

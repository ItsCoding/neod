import { IsoName } from "@neo/shared";
import { useRef, useState } from "react";
import { Banner } from "@/components/ui/banner";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/fields";
import { Progress } from "@/components/ui/progress";
import { formatBytes } from "@/features/machines/format";
import { useChunkedUpload } from "@/features/machines/library/useChunkedUpload";
import { isoListKey } from "@/features/machines/queries";
import { useWatchJob } from "@/lib/use-watch-job";
import { useWindowCloseGuard } from "@/lib/window";

/** A library name from a file name: the characters `IsoName` allows, a leading letter or digit, no `..`. */
export function suggestIsoName(fileName: string): string {
	const cleaned = fileName
		.replace(/[^A-Za-z0-9._+-]+/g, "_")
		.replace(/^[^A-Za-z0-9]+/, "")
		.replace(/\.{2,}/g, ".");
	return cleaned || "image.iso";
}

/** The file picker, the name and the progress of one upload. Follows the copy job once the upload is finished. */
export function UploadPanel({
	box,
	onDone,
}: {
	/** The box whose library the file goes into; none means this server. */
	box?: string;
	onDone: (name: string) => void;
}) {
	const upload = useChunkedUpload();
	const [file, setFile] = useState<File | null>(null);
	const [name, setName] = useState("");
	const picker = useRef<HTMLInputElement>(null);
	const nameCheck = IsoName.safeParse(name);
	const nameProblem =
		name && !nameCheck.success
			? "Use letters, digits, dots, dashes and underscores. Start with a letter or a digit."
			: null;
	const { state, sentBytes, totalBytes, error, jobId } = upload.progress;
	const busy =
		state === "uploading" || state === "paused" || state === "finishing";
	// In a desktop window, closing during an upload asks first: the upload would stop.
	useWindowCloseGuard(
		busy ? "An upload is running. Closing this window stops it." : null,
	);

	// The copy job runs after the last chunk: show its state until it ends, then read the library again.
	const { job } = useWatchJob(jobId, {
		invalidate: [isoListKey],
		onDone: (ended) => {
			if (ended.state === "succeeded") onDone(name);
		},
	});

	const pick = (picked: File | undefined) => {
		if (!picked) return;
		setFile(picked);
		setName(suggestIsoName(picked.name));
	};

	const percent = totalBytes > 0 ? (sentBytes / totalBytes) * 100 : 0;

	return (
		<div className="stack-16">
			<input
				ref={picker}
				type="file"
				accept=".iso,.img,.qcow2,.raw,.vhdx,.vmdk,.xz,application/octet-stream"
				className="sr-only"
				tabIndex={-1}
				onChange={(event) => pick(event.target.files?.[0])}
			/>
			<div className="row between wrap-f g12">
				<div>
					<b>{file ? file.name : "No file selected"}</b>
					{file ? (
						<p className="dim t12">{formatBytes(file.size)}</p>
					) : (
						<p className="dim t12">
							Choose an ISO or a disk image from this computer.
						</p>
					)}
				</div>
				<Button
					icon="upload"
					disabled={busy}
					onClick={() => picker.current?.click()}
				>
					Choose file
				</Button>
			</div>

			<Field
				label="Name in the library"
				htmlFor="upload-name"
				error={nameProblem ?? undefined}
				help="Once added, the name is how machines refer to the image."
			>
				<Input
					id="upload-name"
					name="name"
					mono
					value={name}
					disabled={busy || state === "done"}
					invalid={Boolean(nameProblem)}
					onChange={(event) => setName(event.target.value)}
				/>
			</Field>

			{file && state !== "done" ? (
				<div>
					<Progress
						value={percent}
						max={100}
						label={
							state === "finishing"
								? "Adding to the library…"
								: state === "paused"
									? "Paused"
									: "Uploading"
						}
						right={`${formatBytes(sentBytes)} of ${formatBytes(totalBytes)}`}
					/>
				</div>
			) : null}

			{error ? (
				<Banner kind="error" title="The upload stopped">
					{error}
				</Banner>
			) : null}
			{job?.state === "failed" ? (
				<Banner kind="error" title="Adding the image failed">
					{job.message || "The copy job failed."}
				</Banner>
			) : null}
			{state === "done" ? (
				<Banner kind="success" title="Upload received">
					{job?.state === "succeeded"
						? "The image is in the library."
						: "The image is being added to the library."}
				</Banner>
			) : null}

			<div className="row g8 wrap-f">
				{state === "idle" || state === "failed" || state === "done" ? (
					<Button
						variant="primary"
						icon="upload"
						disabled={
							!file || Boolean(nameProblem) || !name || state === "done"
						}
						onClick={() => file && void upload.start(file, name, box)}
					>
						{state === "failed" ? "Resume upload" : "Start upload"}
					</Button>
				) : null}
				{state === "uploading" ? (
					<Button onClick={upload.pause}>Pause</Button>
				) : null}
				{state === "paused" ? (
					<Button variant="primary" onClick={upload.resume}>
						Resume
					</Button>
				) : null}
				{busy || state === "failed" ? (
					<Button variant="ghost" onClick={upload.abort}>
						Cancel upload
					</Button>
				) : null}
			</div>
		</div>
	);
}

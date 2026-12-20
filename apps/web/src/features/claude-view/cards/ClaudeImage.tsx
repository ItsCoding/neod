import { useEffect, useRef, useState } from "react";
import { useFull } from "../full";

/** One image of a tool result or a message: nothing is fetched before the tap, and the blob URL is revoked when the row goes. */
export function ClaudeImage({
	src,
	itemId,
	index,
	count,
}: {
	src: number;
	itemId: string;
	index: number;
	count: number;
}) {
	const full = useFull();
	const [url, setUrl] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const current = useRef<string | null>(null);
	const gone = useRef(false);
	useEffect(() => {
		gone.current = false;
		return () => {
			gone.current = true;
			if (current.current) URL.revokeObjectURL(current.current);
			current.current = null;
		};
	}, []);
	if (!full) return null;
	const label =
		count > 1 ? `Show image ${index + 1} of ${count}` : "Show image";
	const load = async () => {
		if (busy) return;
		setBusy(true);
		setError(null);
		try {
			const made = await full.image(src, itemId, index);
			if (gone.current) {
				URL.revokeObjectURL(made);
				return;
			}
			current.current = made;
			setUrl(made);
		} catch (e) {
			setError(
				e instanceof Error && e.message
					? e.message
					: "The image could not be loaded",
			);
		} finally {
			setBusy(false);
		}
	};
	return (
		<div className="cv-image">
			{url ? (
				<img
					className="cv-img"
					src={url}
					alt={count > 1 ? `Image ${index + 1}` : "Image"}
				/>
			) : (
				<button
					type="button"
					className="cv-more"
					disabled={busy}
					onClick={load}
				>
					{busy ? "Loading" : label}
				</button>
			)}
			{error ? <div className="cv-warn">{error}</div> : null}
		</div>
	);
}

/** The buttons for `count` images of one item; the old "N images not shown" chip where the thread cannot fetch them. */
export function ClaudeImages({
	src,
	itemId,
	count,
}: {
	src: number | undefined;
	itemId: string;
	count: number;
}) {
	const full = useFull();
	if (count <= 0) return null;
	if (!full || src === undefined)
		return (
			<span className="cv-chip">{`${count} ${count === 1 ? "image" : "images"} not shown`}</span>
		);
	const indexes = Array.from({ length: Math.min(count, 32) }, (_, i) => i);
	return (
		<div className="cv-images">
			{indexes.map((index) => (
				<ClaudeImage
					key={index}
					src={src}
					itemId={itemId}
					index={index}
					count={count}
				/>
			))}
		</div>
	);
}

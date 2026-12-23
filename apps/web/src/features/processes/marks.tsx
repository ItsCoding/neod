import { Badge } from "@/components/ui/badge";
import { shareColor } from "./share-color";

/** The small marks the list, the details and the NAS part draw the same way. */

/** How many colours the shares have; the sixth share starts again. */
export const SHARE_COLORS = 5;

export const ShareSquare = ({ share }: { share: string }) => (
	<i className="prc-sq" data-s={shareColor(share) % SHARE_COLORS} />
);

/** "In use" with what it means; nothing without a title. */
export function InUse({ title }: { title: string | null }) {
	if (!title) return null;
	return (
		<span title={title}>
			<Badge kind="info">In use</Badge>
			{/* the title is for a pointer; this is for a screen reader */}
			<span className="sr-only">: {title}</span>
		</span>
	);
}

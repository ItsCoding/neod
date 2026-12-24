import { BOX_TEXT } from "@neo/shared";
import "@/components/box-chip.css";
import { Icon } from "@/components/icons";

/** The mark of what is on another box and has no backup yet; the whole sentence is its tooltip. */
export function NotBackedUp({
	box,
	thisName,
}: {
	box: string;
	thisName: string;
}) {
	return (
		<span className="bx-nb" title={BOX_TEXT.notBackedUp(box, thisName)}>
			<Icon name="archive" size="xs" />
			Not backed up
		</span>
	);
}

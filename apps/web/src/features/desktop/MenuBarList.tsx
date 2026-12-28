import { AttentionSheet } from "@/features/home/AttentionSheet";
import { useHostMetrics } from "@/features/home/useHostMetrics";

/** "Open the list" of the menu bar's attention menu: the Overview's list, without the Overview. */
export function MenuBarList({ onClose }: { onClose: () => void }) {
	const { conn } = useHostMetrics("1h");
	return <AttentionSheet conn={conn} onClose={onClose} />;
}

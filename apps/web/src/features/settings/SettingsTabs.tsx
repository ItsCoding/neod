import { useGo } from "@/components/shell/nav";
import { Tabs } from "@/components/ui/tabs";
import { useAppHost } from "@/features/native/app-host";
import { useFeatures } from "@/lib/features";
import { type SectionId, visibleSections } from "./sections";

/**
 * Section strip of the settings pages in the classic layout; only shown when more than one section is built. In the native
 * Settings app the sidebar (the phone's list) replaces it, so it renders nothing there.
 */
export function SettingsTabs({ current }: { current: SectionId | "setup" }) {
	const features = useFeatures();
	const go = useGo();
	const native = useAppHost() !== null;
	// (a page that is not built yet has no tab)
	const sections = visibleSections(features).filter(
		(s) => s.soon === undefined,
	);
	if (native || sections.length < 2) return null;
	return (
		<Tabs
			label="Settings sections"
			items={sections.map(({ id, label }) => ({ id, label }))}
			value={current}
			onValueChange={(id) => {
				const section = sections.find((s) => s.id === id);
				if (section && id !== current) go(section.href);
			}}
		/>
	);
}

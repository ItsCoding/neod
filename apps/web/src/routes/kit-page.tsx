import { KIT_SECTIONS } from "@/components/kit-sections";
import { PageHeader, SectionHead } from "@/components/ui/page-header";
import { Segmented } from "@/components/ui/segmented";
import { type Theme, useTheme } from "@/lib/theme";

/** Loaded by `routes/kit.tsx` on demand; keep it out of the main bundle. */
export function KitPage() {
	const { theme, setTheme } = useTheme();
	return (
		<main className="wrap view">
			<PageHeader
				title="Components"
				subtitle="The neod design system, live. Every component, in both themes."
				crumbs={[{ label: "Overview", href: "/home" }, { label: "Components" }]}
				primary={
					<Segmented
						label="Theme"
						value={theme}
						onValueChange={(next) => setTheme(next as Theme)}
						options={[
							{ value: "dark", label: "Dark", icon: "moon" },
							{ value: "light", label: "Light", icon: "sun" },
						]}
					/>
				}
				actions={[{ label: "Secondary", icon: "copy" }]}
			/>
			<div className="stack-24">
				{KIT_SECTIONS.map((s) => (
					<section key={s.id}>
						<SectionHead title={s.title} desc={s.desc} lg />
						<s.Body />
					</section>
				))}
			</div>
		</main>
	);
}

import { dockerNav } from "@/features/docker/app-nav";
import { RootTabs } from "@/features/native/RootTabs";

export type DockerSection =
	"stacks" | "containers" | "images" | "volumes" | "networks";

export function sectionOf(pathname: string): DockerSection {
	const hit = dockerNav.roots.find(
		(s) => s.id !== "stacks" && pathname.startsWith(s.href),
	);
	return (hit?.id as DockerSection | undefined) ?? "stacks";
}

/**
 * The tab strip under the Docker header on a frame that has no sidebar (a narrow window, the classic layout): the five roots
 * with the icon and count of their sidebar rows, drawn like every other app's strip (`RootTabs`).
 */
export function SubNav({
	active,
	counts,
}: {
	active: DockerSection;
	counts: Partial<Record<DockerSection, number>>;
}) {
	const known = Object.fromEntries(
		Object.entries(counts).filter(([, n]) => n !== undefined),
	) as Record<string, number>;
	return <RootTabs nav={dockerNav} current={active} counts={known} />;
}

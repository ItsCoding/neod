import { lazy, Suspense } from "react";
import { Skeleton } from "@/components/ui/empty";
import type { VersionPageProps } from "./VersionPage";

// The viewer is the editor without sync: it belongs to the editor's chunk, fetched when a version is opened.
const VersionPage = lazy(() =>
	import("./VersionPage").then((module) => ({ default: module.VersionPage })),
);

export function LazyVersionPage(props: VersionPageProps) {
	return (
		<Suspense fallback={<Skeleton lines={6} />}>
			<VersionPage {...props} />
		</Suspense>
	);
}

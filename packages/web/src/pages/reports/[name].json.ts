import type { GetStaticPaths } from "astro";

const reports = import.meta.glob<string>("../../data/results/*.json", {
	eager: true,
	query: "?raw",
	import: "default",
});

export const getStaticPaths = (() =>
	Object.entries(reports).map(([path, report]) => ({
		params: { name: path.slice(path.lastIndexOf("/") + 1, -5) },
		props: { report },
	}))) satisfies GetStaticPaths;

export function GET({ props }: { props: { report: string } }) {
	return new Response(props.report, {
		headers: { "Content-Type": "application/json; charset=utf-8" },
	});
}

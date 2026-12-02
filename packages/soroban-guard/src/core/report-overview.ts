import { exitCodeFor } from "./report.ts";
import { type CheckResult, countByStatus } from "./types.ts";

export function reportOverview(results: readonly CheckResult[]) {
	const exitCode = exitCodeFor(results);
	const passed = countByStatus(results, "PASS");
	const findings = results.filter(
		({ status, requirement }) =>
			status === "FAIL" ||
			(status === "NOT_IMPLEMENTED" && requirement === "required"),
	);
	const unassessed = results.filter(
		({ status }) => status === "UNVERIFIABLE" || status === "SKIPPED",
	);
	const optionalMissing = results.filter(
		({ status, requirement }) =>
			status === "NOT_IMPLEMENTED" && requirement === "optional",
	).length;
	const label =
		exitCode === 1
			? "Nonconformant"
			: exitCode === 2
				? "Inconclusive"
				: passed > 0
					? "Conformant"
					: "No checks exercised";
	const counts = [
		results.length === 0
			? "no checks ran"
			: `${passed}/${results.length} passed`,
	];
	if (findings.length > 0) {
		counts.push(
			`${findings.length} finding${findings.length === 1 ? "" : "s"}`,
		);
	}
	if (unassessed.length > 0) counts.push(`${unassessed.length} unassessed`);
	if (optionalMissing > 0) counts.push(`${optionalMissing} optional absent`);
	const interfacePassed = results.filter(
		({ layer, status }) => layer === "interface" && status === "PASS",
	).length;
	const behaviorCount = results.filter(
		({ layer }) => layer === "behavior",
	).length;
	const behaviorUnassessed = unassessed.filter(
		({ layer }) => layer === "behavior",
	).length;
	const coverageNote =
		exitCode === 2 &&
		interfacePassed > 0 &&
		behaviorCount > 0 &&
		behaviorCount === behaviorUnassessed
			? `${interfacePassed} interface check${interfacePassed === 1 ? "" : "s"} passed. Token behavior could not be verified.`
			: undefined;

	return {
		label,
		exitCode,
		counts,
		findings,
		unassessed,
		passed,
		coverageNote,
	};
}

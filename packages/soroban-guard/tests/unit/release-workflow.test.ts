import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
	new URL("../../../../.github/workflows/release.yml", import.meta.url),
	"utf8",
);
const publishStep = workflow
	.split("\n      - ")
	.find((step) =>
		step.startsWith(
			"name: Publish the tested tarball and verify npm integrity\n",
		),
	);
const run = publishStep
	?.split("\n        run: |\n")[1]
	?.split("\n")
	.map((line) => line.slice(10))
	.join("\n");
if (!run?.trim()) throw new Error("Could not find the release publish step");

// Unsetting Bash's special SECONDS variable lets the sleep stub own the clock.
const stubs = `
unset SECONDS
SECONDS=0
trap 'printf "%s" "$SECONDS" > elapsed' EXIT

sleep() { SECONDS=$((SECONDS + $1)); }

npm() {
  case "$1" in
    --version) printf '%s\\n' "$NPM_VERSION" ;;
    publish) printf 'publish\\n' >> uploads ;;
    *) return 99 ;;
  esac
}

curl() {
  local count timeout output reply
  count=$(wc -l < lookups)
  while (( $# > 0 )); do
    case "$1" in
      --max-time) timeout=$2; shift ;;
      --output) output=$2; shift ;;
    esac
    shift
  done
  printf '%s %s\\n' "$SECONDS" "$timeout" >> lookups
  local replies
  IFS=, read -r -a replies <<< "$REPLIES"
  reply="\${replies[count]:-$LAST_REPLY}"
  if [[ "$reply" == transport ]]; then return 7; fi
  if [[ "$reply" == 200 ]]; then printf '%s' "$REGISTRY_METADATA" > "$output"; fi
  printf '%s' "$reply"
}
`;

interface PublishOptions {
	readonly replies: readonly string[];
	readonly registryMatches?: boolean;
	readonly npmVersion?: string;
	readonly expectedIntegrity?: string;
}

function publish({
	replies,
	registryMatches = true,
	npmVersion = "11.19.1",
	expectedIntegrity,
}: PublishOptions) {
	const cwd = mkdtempSync(join(tmpdir(), "soroban-release-test-"));
	try {
		const artifact = "test tarball contents";
		const integrity = `sha512-${createHash("sha512").update(artifact).digest("base64")}`;
		writeFileSync(join(cwd, "soroban-guard-0.5.2.tgz"), artifact);
		writeFileSync(join(cwd, "lookups"), "");
		writeFileSync(join(cwd, "uploads"), "");
		const result = spawnSync(
			"bash",
			["-e", "-o", "pipefail", "-c", stubs + run],
			{
				cwd,
				encoding: "utf8",
				// Catches a hang, not a slow run: the stubbed clock makes the
				// script itself fast, but a busy machine can still delay it.
				timeout: 60_000,
				env: {
					PATH: process.env.PATH,
					VERSION: "0.5.2",
					EXPECTED_INTEGRITY: expectedIntegrity ?? integrity,
					NPM_VERSION: npmVersion,
					REGISTRY_METADATA: JSON.stringify({
						dist: { integrity: registryMatches ? integrity : "different" },
					}),
					REPLIES: replies.join(","),
					LAST_REPLY: replies.at(-1),
				},
			},
		);
		if (result.error) throw result.error;
		const lookups = readFileSync(join(cwd, "lookups"), "utf8").trim();
		return {
			status: result.status,
			output: result.stdout + result.stderr,
			elapsed: Number(readFileSync(join(cwd, "elapsed"), "utf8")),
			lookups: lookups === "" ? [] : lookups.split("\n"),
			uploads: readFileSync(join(cwd, "uploads"), "utf8"),
		};
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}

/** Seconds between consecutive registry lookups. */
function backoff(lookups: readonly string[]): number[] {
	const starts = lookups.map((lookup) => Number(lookup.split(" ")[0]));
	return starts.flatMap((start, index) => {
		const previous = starts[index - 1];
		return previous === undefined ? [] : [start - previous];
	});
}

// The publish step is bash with openssl(1); neither is on a stock Windows
// runner.
describe.skipIf(process.platform === "win32")(
	"npm release verification",
	() => {
		it("checks registry integrity after transient responses clear", () => {
			const replies = [
				"404",
				"404",
				"429",
				"503",
				"404",
				"404",
				"404",
				"404",
				"200",
			];
			const verified = publish({ replies });
			expect(verified.status, verified.output).toBe(0);
			// The workflow's schedule, read back from the lookups it made.
			// The first gap is zero: the check before publishing and the
			// first verification share the same instant.
			const gaps = backoff(verified.lookups);
			expect(gaps[0]).toBe(0);
			expect(gaps.slice(1)).toEqual([2, 4, 8, 16, 20, 20, 20]);
			expect(verified.elapsed).toBe(90);
			expect(verified.uploads).toBe("publish\n");

			const mismatched = publish({ replies, registryMatches: false });
			expect(mismatched.status).toBe(1);
			expect(mismatched.output).toContain(
				"The registry version differs from the tested tarball",
			);
		});

		it("bounds the wait when retryable responses persist", () => {
			const result = publish({ replies: ["404", "429"] });
			expect(result.status).toBe(1);
			expect(result.output).toContain(
				"verification timed out (last status: 429)",
			);
			expect(result.elapsed).toBe(180);
			for (const lookup of result.lookups.slice(1)) {
				const [started = 0, timeout = 0] = lookup.split(" ").map(Number);
				expect(timeout).toBeGreaterThan(0);
				expect(started + timeout).toBeLessThanOrEqual(180);
			}
		});

		it("stops immediately on a non-retryable response", () => {
			const result = publish({ replies: ["404", "403", "200"] });
			expect(result.status).toBe(1);
			expect(result.output).toContain("npm registry returned HTTP 403");
			expect(result.lookups).toHaveLength(2);
			expect(result.elapsed).toBe(0);
		});

		it("records a failed curl as 000 under the workflow's strict shell settings", () => {
			const result = publish({ replies: ["404", "transport"] });
			expect(result.status).toBe(1);
			expect(result.output).toContain(
				"verification timed out (last status: 000)",
			);
			expect(result.lookups.length).toBeGreaterThan(2);
		});

		it("refuses to publish when npm is older than trusted publishing needs", () => {
			const result = publish({ replies: ["404"], npmVersion: "11.5.0" });
			expect(result.status).toBe(1);
			expect(result.output).toContain(
				"npm trusted publishing requires npm 11.5.1 or later. Found 11.5.0.",
			);
			expect(result.uploads).toBe("");
		});

		it("does not publish a version the registry already has", () => {
			const result = publish({ replies: ["200"] });
			expect(result.status, result.output).toBe(0);
			expect(result.lookups).toHaveLength(1);
			expect(result.uploads).toBe("");
		});

		it("reports only the integrity mismatch when the registry version was already there", () => {
			const result = publish({ replies: ["200"], registryMatches: false });
			expect(result.status, result.output).toBe(1);
			expect(result.output).toContain(
				"The registry version differs from the tested tarball.",
			);
			expect(result.output).not.toMatch(/rerun|repacked/);
			expect(result.uploads).toBe("");
		});

		it("reads the Node version from .nvmrc and builds the site in the package job", () => {
			const [packageJob = "", publishJob = ""] = workflow.split("\n  publish:");
			for (const job of [packageJob, publishJob]) {
				expect(job).not.toContain("node-version: 24");
			}
			expect(publishJob).toContain("node-version-file: .nvmrc");
			expect(publishJob.indexOf("actions/checkout@")).toBeGreaterThan(-1);
			expect(publishJob.indexOf("actions/checkout@")).toBeLessThan(
				publishJob.indexOf("actions/setup-node@"),
			);
			expect(packageJob).toContain("pnpm --filter @soroban-guard/web build");
		});

		// A failed-job retry reruns only publish, which still reads the
		// package job's outputs from the attempt that tested the tarball. So
		// publish must fetch that upload by its id and check the digest the
		// same attempt recorded: an artifact chosen by name could be another
		// attempt's bytes.
		it("publishes the artifact the package job uploaded, selected by id", () => {
			const [packageJob = "", publishJob = ""] = workflow.split("\n  publish:");
			expect(packageJob).toContain(
				"artifact-id: ${{ steps.upload.outputs.artifact-id }}",
			);
			expect(packageJob).toContain(
				"integrity: ${{ steps.pack.outputs.integrity }}",
			);
			const upload = packageJob.slice(
				packageJob.indexOf("actions/upload-artifact@"),
			);
			expect(upload).toMatch(/\n\s+id: upload\n/);
			expect(upload).toContain("${{ github.run_attempt }}");

			const download = publishJob.slice(
				publishJob.indexOf("actions/download-artifact@"),
				publishJob.indexOf("- name: Publish the tested tarball"),
			);
			expect(download).toContain(
				"artifact-ids: ${{ needs.package.outputs.artifact-id }}",
			);
			expect(download).not.toMatch(/^\s+name:/m);
			expect(publishStep).toContain(
				"EXPECTED_INTEGRITY: ${{ needs.package.outputs.integrity }}",
			);
		});

		it("fails on an initial server error instead of retrying", () => {
			const result = publish({ replies: ["500"] });
			expect(result.status).toBe(1);
			expect(result.output).toContain("npm registry returned HTTP 500");
			expect(result.lookups).toHaveLength(1);
			expect(result.uploads).toBe("");
		});

		it("rejects a tarball whose digest differs from the tested artifact", () => {
			const result = publish({
				replies: ["200"],
				expectedIntegrity: "sha512-not-the-tested-tarball",
			});
			expect(result.status).toBe(1);
			expect(result.output).toContain(
				"Downloaded tarball differs from the tested artifact",
			);
			expect(result.lookups).toHaveLength(0);
			expect(result.uploads).toBe("");
		});
	},
);

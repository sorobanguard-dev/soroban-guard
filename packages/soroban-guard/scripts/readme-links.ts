/**
 * Make the README's repository-relative links absolute for npmjs.com.
 *
 * The README's relative links (`docs/check-reference.md`,
 * `CONTRIBUTING.md`, …) resolve against the package on npmjs.com, not the
 * repository, so the published copy points them at GitHub instead. The
 * root file keeps its relative links for readers on GitHub.
 *
 * A link target is rewritten when it is neither absolute, an in-page
 * anchor, nor a mailto:, tel:, data: or protocol-relative URL — i.e. a
 * path into the repository. Links, written
 * as `[text](path)` or as an HTML `<a href="path">`, go to `repo` (a GitHub
 * page); images, written as `![alt](path)` or as an HTML
 * `<img src="path">`, go to `raw`, since an image must load the file itself
 * and a GitHub page is HTML.
 */
/**
 * The GitHub page and raw-file bases for one release tag, such as
 * `v0.5.4`. Each published README points at its own release, so links
 * keep resolving to the tree that release was cut from.
 */
export function versionUrls(version: string): {
	repo: string;
	raw: string;
} {
	return {
		repo: `https://github.com/sorobanguard-dev/soroban-guard/blob/v${version}/`,
		raw: `https://raw.githubusercontent.com/sorobanguard-dev/soroban-guard/v${version}/`,
	};
}

const RELATIVE_IMAGE =
	/(!\[[^\]]*\])\((?!https?:|#|mailto:|tel:|data:|\/\/)(?:\.\/)?([^)\s]+)\)/g;
const RELATIVE_LINK =
	/\]\((?!https?:|#|mailto:|tel:|data:|\/\/)(?:\.\/)?([^)\s]+)\)/g;
const RELATIVE_IMG_SRC =
	/(<img\b[^>]*?\bsrc=")(?!https?:|data:|\/\/)(?:\.\/)?([^"]+)"/g;
const RELATIVE_HREF =
	/(<a\b[^>]*?\bhref=")(?!https?:|#|mailto:|tel:|data:|\/\/)(?:\.\/)?([^"]+)"/g;

export function absoluteLinks(
	readme: string,
	repo: string,
	raw: string,
): { text: string; changed: number } {
	let changed = 0;
	// Images first: once their targets are absolute, the link pass below
	// skips them, so an image nested in a link (a badge) is still handled.
	const text = readme
		.replace(RELATIVE_IMAGE, (_match, image: string, path: string) => {
			changed += 1;
			return `${image}(${raw}${path})`;
		})
		.replace(RELATIVE_IMG_SRC, (_match, opening: string, path: string) => {
			changed += 1;
			return `${opening}${raw}${path}"`;
		})
		.replace(RELATIVE_LINK, (_match, path: string) => {
			changed += 1;
			return `](${repo}${path})`;
		})
		.replace(RELATIVE_HREF, (_match, opening: string, path: string) => {
			changed += 1;
			return `${opening}${repo}${path}"`;
		});
	return { text, changed };
}

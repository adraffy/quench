// Compile the UI's Tailwind CSS ourselves, from quench's own source files.
//
// bun-plugin-tailwind finds class names by scanning the build's `root` (default:
// the current directory, i.e. the user's Foundry project) and by watching the module
// graph, but it skips files under node_modules and ~/.bun — exactly where a global
// `bun add -g` install lives. That produced CSS with no utility classes. Reading
// ui/**/*.{ts,tsx} ourselves and handing the contents to Tailwind's scanner works
// wherever quench is installed and whatever folder it's run from.

import { join } from "node:path";
import { compile, optimize } from "@tailwindcss/node";
import { Scanner } from "@tailwindcss/oxide";

export type UiCssStats = { files: number; candidates: number; bytes: number; utilities: boolean };

export async function buildUiCss(uiDir: string, { minify = true, stats }: { minify?: boolean; stats?: (s: UiCssStats) => void } = {}): Promise<string> {
	const entry = join(uiDir, "styles.css");
	const compiler = await compile(await Bun.file(entry).text(), { base: uiDir, onDependency: () => {} });

	const files: { content: string; extension: string }[] = [];
	for (const rel of new Bun.Glob("**/*.{ts,tsx}").scanSync({ cwd: uiDir })) {
		files.push({ content: await Bun.file(join(uiDir, rel)).text(), extension: rel.split(".").pop()! });
	}
	const candidates = new Scanner({}).scanFiles(files);

	const built = compiler.build(candidates);
	const css = minify ? optimize(built, { minify: true }).code : built;
	stats?.({ files: files.length, candidates: candidates.length, bytes: css.length, utilities: css.includes(".flex{") });
	return css;
}

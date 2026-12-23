// The docs name every command and option, and their links (and the page's) lead somewhere.

import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { DOCS as LINKED } from "../ui/lib/docs.ts";

const ROOT = join(import.meta.dir, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const DOCS = ["README.md", "AGENTS.md", ...readdirSync(join(ROOT, "docs")).filter((f) => f.endsWith(".md")).map((f) => `docs/${f}`)];

/** GitHub's anchors for a file's headings (not the comments in its code blocks). */
const anchors = (text: string) =>
	[...text.replace(/^```.*?^```/gms, "").matchAll(/^#+ (.*)$/gm)].map((m) => m[1]!.toLowerCase().replace(/[^\p{L}\p{N}\- _]/gu, "").trim().replaceAll(" ", "-"));

test("docs/cli.md has everything in `quench --help`, and the README's table every command", () => {
	const help = Bun.spawnSync([process.execPath, join(ROOT, "src/cli.ts"), "--help"]).stdout.toString();
	const cli = read("docs/cli.md");
	const commands = [...new Set([...help.matchAll(/^ {2}quench ([a-z]+)/gm)].map((m) => m[1]!))];
	expect(commands).toContain("interfaces");
	expect(commands.filter((c) => !cli.includes(`quench ${c}`))).toEqual([]);
	expect(commands.filter((c) => !new RegExp(`^\\| \\[?\`quench ${c}\\b`, "m").test(read("README.md")))).toEqual([]);
	const options = [...new Set(help.match(/--[a-z][a-z-]+/g))];
	expect(options).toContain("--profile");
	expect(options.filter((o) => !new RegExp(`${o}(?![a-z-])`).test(cli))).toEqual([]);
});

test("links between the docs, and from the page, lead to a file and a heading that exist", () => {
	const broken: string[] = [];
	for (const doc of DOCS) {
		const own = anchors(read(doc));
		for (const h of new Set(own.filter((a, i) => own.indexOf(a) !== i))) broken.push(`${doc}: two headings are #${h}`);
		for (const [, target] of read(doc).replace(/^```.*?^```/gms, "").replace(/`[^`\n]*`/g, "").matchAll(/\]\(([^)\s]+)\)/g)) {
			if (/^https?:/.test(target!)) continue;
			const [file, anchor] = target!.split("#") as [string, string?];
			const path = file ? relative(ROOT, join(ROOT, dirname(doc), file)) : doc;
			if (!existsSync(join(ROOT, path)) || (anchor && !anchors(read(path)).includes(anchor))) broken.push(`${doc}: ${target}`);
		}
	}
	// the page's help links
	for (const { path } of Object.values(LINKED)) {
		const [file, anchor] = path.split("#") as [string, string?];
		if (!DOCS.includes(file) || (anchor && !anchors(read(file)).includes(anchor))) broken.push(`ui/lib/docs.ts: ${path}`);
	}
	expect(broken).toEqual([]);
});

import { expect, test } from "bun:test";
import type { Contract } from "../src/artifacts.ts";
import { categorize, dropStale } from "../src/artifacts.ts";
import type { Project } from "../src/project.ts";

const MIN = 60_000;
const art = (file: string, version: string, mtime: number) =>
	({ fqn: "src/Token.sol:Token", id: "src/Token.sol:Token", artifactFile: file, mtime, compiler: { version } }) as unknown as Contract;

const solar = art("out/Token.sol/Token.json", "0.8.39+commit.a849fe3d.solar.0.3.1", 0);
const solc = art("out/src/Token.sol/Token.json", "0.8.38+commit.1835d247", 5 * MIN);

test("switched Solar → solc: the Solar leftovers are stale", () => {
	const { kept, stale } = dropStale([solar, solc], { solar: false });
	expect(kept).toEqual([solc]);
	expect(stale).toEqual([solar.artifactFile]);
});

test("configured for Solar: the solc artifacts are stale, even if newer", () => {
	const { kept, stale } = dropStale([solar, solc], { solar: true });
	expect(kept).toEqual([solar]);
	expect(stale).toEqual([solc.artifactFile]);
});

test("same compiler, older build left behind: newest wins", () => {
	const old = art("out/Token.sol/Token.json", "0.8.30+commit.x", 0);
	const { kept, stale } = dropStale([old, solc]);
	expect(kept).toEqual([solc]);
	expect(stale).toEqual([old.artifactFile]);
});

test("one build with two compiler versions keeps both", () => {
	const a = art("out/Token.sol/Token.0.8.20.json", "0.8.20+commit.x", 1000);
	const b = art("out/Token.sol/Token.0.8.30.json", "0.8.30+commit.y", 3000);
	const { kept, stale } = dropStale([a, b]);
	expect(kept).toEqual([a, b]);
	expect(stale).toEqual([]);
});

test("a file's category is the innermost of forge's folders", () => {
	const of = (config: Partial<Project["config"]>) => (path: string) => categorize({ root: "/p", config: { src: "src", test: "test", script: "script", libs: ["lib"], ...config } } as Project, path);
	const usual = of({});
	expect(["src/A.sol", "lib/oz/A.sol", "test/A.sol", "script/A.sol", "node_modules/A.sol", "srcs/A.sol"].map(usual)).toEqual(["src", "lib", "test", "script", "other", "other"]);
	const root = of({ src: "." });
	expect(["A.sol", "token/A.sol", "lib/oz/src/A.sol", "test/A.sol"].map(root)).toEqual(["src", "src", "lib", "test"]);
	for (const src of ["./contracts", "contracts/", "/p/contracts"]) expect(of({ src })("contracts/A.sol")).toBe("src");
	expect(of({ src: "contracts", test: "contracts/test" })("contracts/test/A.sol")).toBe("test");
	expect(of({ test: "src" })("src/A.sol")).toBe("src");
});

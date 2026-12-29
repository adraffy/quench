import { expect, test } from "bun:test";
import type { ContractInfo } from "../ui/api.ts";
import type { Folder } from "../ui/lib/tree.ts";
import { folderTree, startsOpen } from "../ui/lib/tree.ts";

const tree = (files: Record<string, ContractInfo["category"]>) => folderTree(Object.entries(files).map(([path, category]) => ({ path, category }) as ContractInfo));

/** The folders that start open, whether or not the ones above them do. */
function open(f: Folder): string[] {
	return [...f.folders.values()].flatMap((sub) => [...(startsOpen(sub, f) ? [sub.path] : []), ...open(sub)]);
}

test("only the folders of source contracts start open", () => {
	expect(open(tree({
		"src/A.sol": "src",
		"src/token/B.sol": "src",
		"lib/oz/access/C.sol": "lib",
		"lib/oz/token/D.sol": "lib",
		"lib/solady/E.sol": "lib",
		"test/F.sol": "test",
		"dependencies/G.sol": "other",
	}))).toEqual(["src", "src/token"]);
});

test("a source folder further down: the way to it is open, its siblings aren't", () => {
	expect(open(tree({ "packages/a/src/A.sol": "src", "packages/a/mocks/B.sol": "other", "packages/b/src/C.sol": "other", "packages/b/D.sol": "other" }))).toEqual(["packages", "packages/a", "packages/a/src"]);
});

test("a folder that is all its parent has opens with it", () => {
	expect(open(tree({ "src/A.sol": "src", "lib/oz/contracts/access/B.sol": "lib", "lib/oz/contracts/token/C.sol": "lib" }))).toEqual(["src", "lib/oz", "lib/oz/contracts"]);
});

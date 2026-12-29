import type { ContractInfo } from "../api.ts";

/** A folder of the contract list: its subfolders and its files (each file's contracts), by name. */
export type Folder = {
	path: string;
	folders: Map<string, Folder>;
	files: Map<string, ContractInfo[]>;
	/** has contracts from forge's source folder (`src` in foundry.toml), here or further down */
	source: boolean;
};

const emptyFolder = (path: string): Folder => ({ path, folders: new Map(), files: new Map(), source: false });

export function folderTree(list: readonly ContractInfo[]): Folder {
	const root = emptyFolder("");
	for (const c of list) {
		const parts = c.path.split("/");
		const file = parts.pop()!;
		let dir = root;
		for (const p of parts) {
			let next = dir.folders.get(p);
			if (!next) dir.folders.set(p, (next = emptyFolder(dir.path ? `${dir.path}/${p}` : p)));
			if (c.category === "src") next.source = true;
			dir = next;
		}
		dir.files.set(file, [...(dir.files.get(file) ?? []), c]);
	}
	return root;
}

/** Whether a folder nobody has touched is open: it leads to source contracts, or it's all its parent has (a click on the parent goes through it). */
export const startsOpen = (f: Folder, parent: Folder) => f.source || (parent.folders.size === 1 && parent.files.size === 0);

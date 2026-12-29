// Builds made with Solar (Paradigm's Solidity compiler), and who can verify them. Shared with the page.

import type { Verifier } from "./verify.ts";

/** Solar's own version in a compiler version: "0.8.39+commit.a849fe3d.solar.0.3.1" → "0.3.1"; undefined for solc. */
export const solarVersion = (compiler: string | undefined) => compiler?.match(/\bsolar\.(\d+\.\d+\.\d+[\w.-]*)/i)?.[1];

const PROFILE = 'build with solc: add [profile.quench] with solc = "0.8.x" to foundry.toml, which quench uses by itself';

/** Why `verifier` can't take code from this compiler, or undefined if it can. Sourcify recompiles with Solar since 0.3.0. */
export function solarProblem(verifier: Verifier, compiler: string | undefined): string | undefined {
	const version = solarVersion(compiler);
	if (!version) return undefined;
	if (verifier !== "sourcify") return `built with Solar, which only Sourcify can verify for now. For the others, ${PROFILE}`;
	const [major = 0, minor = 0] = version.split(".").map(Number);
	return major > 0 || minor >= 3 ? undefined : `built with Solar ${version}, and Sourcify needs 0.3.0 or later. To verify it, ${PROFILE}`;
}

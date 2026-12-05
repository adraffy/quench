// A plan that deploys Box behind an ERC-1967 proxy (quench's own, since this project has none).
// From the quench repo:
//   bun run try test/example/deploy/proxy.ts --anvil --dry
import { plan } from "quench";

export default plan()
	// Box is the implementation (recorded as BoxImpl); the proxy calls Box.initialize(wallet, 42)
	.deploy("box", "Box", [], ({ wallet }) => ({ proxy: { args: [wallet, 42] } }))
	// box is the proxy, with Box's functions
	.call("set", ({ box }) => box.set(43))
	.compute("value", ({ box }) => box.value());

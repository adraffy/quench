// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Holds a value, meant to sit behind an ERC-1967 proxy: deploy it with "Behind a proxy"
/// (or a plan's `proxy` option), and the proxy calls `initialize` instead of a constructor.
/// @dev UUPS: the upgrade function lives here, not in the proxy. A minimal stand-in for
/// OpenZeppelin's Initializable and UUPSUpgradeable, so the example needs no dependencies.
contract Box {
    /// @dev bytes32(uint256(keccak256("eip1967.proxy.implementation")) - 1)
    bytes32 internal constant IMPLEMENTATION_SLOT = 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc;

    address public owner;
    uint256 public value;
    bool private initialized;

    event Upgraded(address indexed implementation);

    error AlreadyInitialized();
    error NotOwner();

    /// @param owner_ Who can set the value and upgrade.
    /// @param value_ The value to start with.
    function initialize(address owner_, uint256 value_) external {
        if (initialized) revert AlreadyInitialized();
        initialized = true;
        owner = owner_;
        value = value_;
    }

    function set(uint256 value_) external {
        if (msg.sender != owner) revert NotOwner();
        value = value_;
    }

    /// @notice Points the proxy at `implementation`, then calls it with `data` (if any).
    function upgradeToAndCall(address implementation, bytes calldata data) external payable {
        if (msg.sender != owner) revert NotOwner();
        assembly {
            sstore(IMPLEMENTATION_SLOT, implementation)
        }
        emit Upgraded(implementation);
        if (data.length > 0) {
            (bool ok, bytes memory ret) = implementation.delegatecall(data);
            if (!ok) {
                assembly {
                    revert(add(ret, 32), mload(ret))
                }
            }
        }
    }
}

/// @notice Box, upgraded: `increment` adds `step` to the value. Upgrade a Box proxy to it with
/// `migrate` as the call, which sets `step` once (the proxy's storage is Box's, plus `step`).
contract BoxV2 is Box {
    uint256 public step;

    error AlreadyMigrated();

    /// @param step_ What `increment` adds.
    function migrate(uint256 step_) external {
        if (msg.sender != owner) revert NotOwner();
        if (step != 0) revert AlreadyMigrated();
        step = step_;
    }

    function increment() external {
        value += step;
    }
}

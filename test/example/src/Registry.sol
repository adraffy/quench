// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Name registry under a root node. Shows bytes32 (try "Compute from… → namehash"),
/// an enum, and a string array in quench's constructor form.
contract Registry {
    enum Mode {
        Open,
        Allowlist,
        Closed
    }

    address public owner;
    bytes32 public immutable root;
    Mode public mode;
    mapping(bytes32 node => address) public records;

    event Registered(bytes32 indexed node, string label, address owner);

    /// @param owner_ Who manages the registry.
    /// @param root_ The node names are registered under, e.g. namehash("example.eth").
    /// @param mode_ 0 = Open, 1 = Allowlist, 2 = Closed.
    /// @param reserved Labels registered to the owner at once.
    constructor(address owner_, bytes32 root_, Mode mode_, string[] memory reserved) {
        owner = owner_;
        root = root_;
        mode = mode_;
        for (uint256 i; i < reserved.length; i++) {
            bytes32 node = keccak256(abi.encodePacked(root_, keccak256(bytes(reserved[i]))));
            records[node] = owner_;
            emit Registered(node, reserved[i], owner_);
        }
    }
}

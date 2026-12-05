// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20} from "./interfaces/IERC20.sol";

/// @title Token vault
/// @notice Holds deposits of one token, up to a cap.
/// Its `asset` parameter is typed IERC20, so quench suggests deployed tokens for it.
contract Vault {
    IERC20 public immutable asset;
    address public owner;
    uint256 public cap;
    uint256 public totalDeposits;
    mapping(address => uint256) public deposits;

    error NotAContract(address asset);
    error CapExceeded(uint256 cap);
    error NotOwner();
    error TransferFailed();

    /// @param asset_ The token it holds; must be a contract.
    /// @param owner_ Who can withdraw.
    /// @param cap_ The most it holds in total, in the token's smallest unit.
    constructor(IERC20 asset_, address owner_, uint256 cap_) {
        // try an EOA here to see quench decode the revert in its preview
        if (address(asset_).code.length == 0) revert NotAContract(address(asset_));
        asset = asset_;
        owner = owner_;
        cap = cap_;
    }

    function deposit(uint256 amount) external {
        if (totalDeposits + amount > cap) revert CapExceeded(cap);
        totalDeposits += amount;
        deposits[msg.sender] += amount;
        if (!asset.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
    }

    function setCap(uint256 cap_) external {
        if (msg.sender != owner) revert NotOwner();
        cap = cap_;
    }
}

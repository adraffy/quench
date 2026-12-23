// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IContractNamer} from "./interfaces/IContractNamer.sol";

/// @notice Anyone can sign it. Its ENS name can be set by the owner, or by an account the owner
/// picks for that alone, so quench shows "Nameable via Ownable or IContractNamer".
contract Guestbook is IContractNamer {
    address public owner;
    address public namer;

    event Signed(address indexed guest, string message);

    error NotOwner();

    /// @param owner_ Who can pick the namer, and name the contract too.
    /// @param namer_ Who else can set its ENS name; the zero address for no one.
    constructor(address owner_, address namer_) {
        owner = owner_;
        namer = namer_;
    }

    function sign(string calldata message) external {
        emit Signed(msg.sender, message);
    }

    function setNamer(address namer_) external {
        if (msg.sender != owner) revert NotOwner();
        namer = namer_;
    }

    /// @inheritdoc IContractNamer
    function isContractNamer(address account) external view returns (bool) {
        return account != address(0) && account == namer;
    }
}

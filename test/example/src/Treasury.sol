// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Sets `owner = msg.sender`, the common Ownable pattern. Deployed through the CREATE2
/// factory (quench's default), msg.sender is the factory, so it would own this; quench warns.
/// Deploy it with CREATE instead, or take the owner as an argument (like Vault does).
contract Treasury {
    address public owner;

    error NotOwner();
    error PaymentFailed();

    constructor() {
        owner = msg.sender;
    }

    receive() external payable {}

    function withdraw(address payable to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert PaymentFailed();
    }
}

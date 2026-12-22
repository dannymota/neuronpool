// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title NeuronPool daily job-receipt Merkle roots (T75.1)
/// @notice Minimal store(root, day) used by the coordinator cron on Base.
contract Receipts {
    mapping(uint256 => bytes32) public roots;

    event Stored(uint256 indexed day, bytes32 root);

    function store(bytes32 root, uint256 day) external {
        roots[day] = root;
        emit Stored(day, root);
    }
}

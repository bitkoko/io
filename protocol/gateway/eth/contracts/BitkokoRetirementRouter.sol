// SPDX-License-Identifier: MIT
// The Bitkoko Gateway's retirement router (docs/GATEWAY-SPEC.md §3, "Retiring through the router"). Deployed on the
// source chain; the app sends every retirement through it.
//
// A holder retires a token by sending it here with `safeTransferFrom`, with `data = abi.encode(retirementAddress,
// deadline)`. In the same call the router forwards it to the retirement address, or, once `block.timestamp` is past
// the deadline, refuses: the whole transfer reverts and the token stays with the holder. So a retirement signed while
// a route was open cannot reach Ethereum after its deadline, which the app keeps well inside the route's claim window.
// That is what lets a "nothing arrived" statement after the window settle a registered migration for good (Codex
// review of 1889b20, S1): ERC-721 and ERC-1155 transfers have no expiry of their own.
//
// No owner, no storage, no approvals, no upgrade: it never holds a token past the call that delivered it, and it
// moves only the token it was just sent, from itself, to the address the sender named.
pragma solidity ^0.8.20;

interface IERC721Forward {
    function safeTransferFrom(address from, address to, uint256 tokenId) external;
}

interface IERC1155Forward {
    function safeTransferFrom(address from, address to, uint256 id, uint256 amount, bytes calldata data) external;
}

contract BitkokoRetirementRouter {
    /// The retirement was signed with a deadline that has passed: nothing moves.
    error Expired(uint64 deadline, uint256 nowTimestamp);
    /// The data does not name a retirement address.
    error NoDestination();
    /// One token per retirement: batches are refused.
    error BatchNotSupported();

    /// ERC-721: forwards `tokenId` from this router to the retirement address in `data`, before the deadline.
    function onERC721Received(address, address, uint256 tokenId, bytes calldata data) external returns (bytes4) {
        address destination = _destination(data);
        IERC721Forward(msg.sender).safeTransferFrom(address(this), destination, tokenId);
        return this.onERC721Received.selector;
    }

    /// ERC-1155: forwards `amount` of `id` from this router to the retirement address in `data`, before the deadline.
    function onERC1155Received(address, address, uint256 id, uint256 amount, bytes calldata data) external returns (bytes4) {
        address destination = _destination(data);
        IERC1155Forward(msg.sender).safeTransferFrom(address(this), destination, id, amount, "");
        return this.onERC1155Received.selector;
    }

    function onERC1155BatchReceived(address, address, uint256[] calldata, uint256[] calldata, bytes calldata) external pure returns (bytes4) {
        revert BatchNotSupported();
    }

    /// ERC-165, for token contracts that check a receiver's interfaces.
    function supportsInterface(bytes4 interfaceId) external pure returns (bool) {
        return interfaceId == 0x01ffc9a7 // ERC-165
            || interfaceId == 0x150b7a02 // ERC-721 receiver
            || interfaceId == 0x4e2312e0; // ERC-1155 receiver
    }

    function _destination(bytes calldata data) private view returns (address destination) {
        if (data.length != 64) revert NoDestination();
        uint64 deadline;
        (destination, deadline) = abi.decode(data, (address, uint64));
        if (block.timestamp > deadline) revert Expired(deadline, block.timestamp);
        if (destination == address(0) || destination == address(this)) revert NoDestination();
    }
}

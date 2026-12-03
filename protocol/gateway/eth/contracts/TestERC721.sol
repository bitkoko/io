// SPDX-License-Identifier: MIT
// A plain OpenZeppelin ERC-721 for the Gateway test bed: anyone can mint, so tests can create holders freely.
pragma solidity ^0.8.20;

import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";

contract TestERC721 is ERC721 {
    constructor() ERC721("Gateway Test 721", "GT721") {}

    function mint(address to, uint256 tokenId) external {
        _mint(to, tokenId);
    }
}

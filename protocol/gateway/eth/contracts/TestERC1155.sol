// SPDX-License-Identifier: MIT
// A plain OpenZeppelin ERC-1155 for the Gateway test bed: anyone can mint, so tests can create holders freely.
pragma solidity ^0.8.20;

import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";

contract TestERC1155 is ERC1155 {
    constructor() ERC1155("https://example.test/{id}.json") {}

    function mint(address to, uint256 id, uint256 amount) external {
        _mint(to, id, amount, "");
    }
}

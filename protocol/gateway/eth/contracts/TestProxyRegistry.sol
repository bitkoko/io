// SPDX-License-Identifier: MIT
// Stands in for OpenSea's Wyvern ProxyRegistry, which the Shared Storefront asks for each user's proxy. It returns
// no proxy for anyone unless a test sets one, so the Storefront's approvals come only from what a test does.
pragma solidity ^0.8.20;

contract TestProxyRegistry {
    mapping(address => address) public proxies;

    function setProxy(address user, address proxy) external {
        proxies[user] = proxy;
    }
}

// SPDX-License-Identifier: Apache-2.0
pragma solidity 0.8.24;

/// Minimal ERC-20 for tests. `init` exists so it can be installed with anvil_setCode
/// at a real registry address (constructor storage does not survive setCode).
contract TestToken {
    event Transfer(address indexed from, address indexed to, uint256 value);
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    bool private inited;
    mapping(address => uint256) public balanceOf;

    function init(string calldata s, uint8 d) external {
        require(!inited, "inited");
        inited = true;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 v) external {
        totalSupply += v;
        balanceOf[to] += v;
        emit Transfer(address(0), to, v);
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        emit Transfer(msg.sender, to, v);
        return true;
    }
}

/// Emits a perfectly shaped Transfer log, but `transfer` always reverts.
contract PoisonToken {
    event Transfer(address indexed from, address indexed to, uint256 value);
    function airdrop(address to, uint256 v) external { emit Transfer(address(this), to, v); }
    function balanceOf(address) external pure returns (uint256) { return 1e30; }
    function transfer(address, uint256) external pure returns (bool) { revert("poison"); }
}

/// Emits the ERC-721 shape (tokenId indexed => 4 topics) from a registry address.
contract NftLike {
    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    function emitNft(address to, uint256 id) external { emit Transfer(address(0), to, id); }
}

/// bytes32 symbol, like MKR.
contract Bytes32Symbol {
    function symbol() external pure returns (bytes32) { return "MKR"; }
    function decimals() external pure returns (uint8) { return 18; }
    function totalSupply() external pure returns (uint256) { return 1; }
}

/// Forwards ETH: a contract-originated native transfer, which emits no log.
contract NativeForwarder {
    function forward(address payable to) external payable { to.transfer(msg.value); }
}

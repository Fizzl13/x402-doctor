// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

/// For the tests only: a dollar token with EIP-3009 and EIP-1271, in the shape of USDT on X Layer (the version with `bytes signature`).
contract MockToken {
    string public constant name = unicode"USD₮0";
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(bytes32 => bool)) public authorizationState;
    bool public refuse; // transfer returns false
    event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce);
    event Transfer(address indexed from, address indexed to, uint256 value);
    bytes32 constant TYPE = keccak256("TransferWithAuthorization(address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce)");

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), keccak256(bytes(name)), keccak256("1"), block.chainid, address(this)));
    }

    function mint(address to, uint256 amount) external { balanceOf[to] += amount; }
    function setRefuse(bool on) external { refuse = on; }

    mapping(address => mapping(address => uint256)) public allowance;
    function approve(address spender, uint256 amount) external returns (bool) { allowance[msg.sender][spender] = amount; return true; }

    function transfer(address to, uint256 amount) external returns (bool) {
        if (refuse) return false;
        balanceOf[msg.sender] -= amount;
        balanceOf[to] += amount;
        return true;
    }

    function transferWithAuthorization(address from, address to, uint256 value, uint256 validAfter, uint256 validBefore, bytes32 nonce, bytes calldata signature) external {
        require(block.timestamp > validAfter && block.timestamp < validBefore, "time");
        require(!authorizationState[from][nonce], "used");
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", DOMAIN_SEPARATOR(), keccak256(abi.encode(TYPE, from, to, value, validAfter, validBefore, nonce))));
        (bool ok, bytes memory out) = from.staticcall(abi.encodeWithSignature("isValidSignature(bytes32,bytes)", digest, signature));
        require(ok && out.length == 32 && bytes4(abi.decode(out, (bytes32))) == 0x1626ba7e, "signature");
        authorizationState[from][nonce] = true;
        emit AuthorizationUsed(from, nonce); // in this order, as the real token does
        balanceOf[from] -= value;
        balanceOf[to] += value;
        emit Transfer(from, to, value);
    }

    function permit(address owner, address spender, uint256 value, uint256 deadline, bytes calldata signature) external {
        bytes32 digest = keccak256(abi.encodePacked(hex"1901", DOMAIN_SEPARATOR(), keccak256(abi.encode(spender, value, deadline))));
        (bool ok, bytes memory out) = owner.staticcall(abi.encodeWithSignature("isValidSignature(bytes32,bytes)", digest, signature));
        require(ok && out.length == 32 && bytes4(abi.decode(out, (bytes32))) == 0x1626ba7e, "signature");
        balanceOf[spender] += value; // for the test it is as good as taken
    }
}

// SPDX-License-Identifier: AGPL-3.0-only
pragma solidity 0.8.39;

import {AgentVault} from "./AgentVault.sol";
import {MLDSA65} from "./MLDSA65.sol";

/// A badge in an ordinary wallet that names an agent vault: on that day the wallet's key and the vault owner's ML-DSA-65 key signed for each
/// other, and X Layer checked both. It can't be transferred (ERC-721 and ERC-5192, a "soulbound" token).
///
/// There is one for each vault, and its number is the vault's address. The vault's owner can take it back or put it in another wallet that
/// agrees, and the wallet that has it can give it up. Nothing here can touch the vault, and nobody has any power over this contract.
///
/// What it doesn't say: that the wallet is post-quantum (it isn't), or that the vault has money in it or good rules.
contract VaultBadge {
    struct Badge {
        address holder;
        uint64 since;
        bytes32 ownerKeyHash; // the vault's owner key at that moment
    }

    string public constant name = "Fizzl Vault Badge";
    string public constant symbol = "FIZZLVAULT";
    string private constant STATEMENT = "Put a badge in this wallet that names my agent vault. Everybody can see it. It moves no money and can't be transferred.";
    bytes32 private constant CLAIM = keccak256("Badge(string statement,address wallet,address vault,bytes32 ownerKey,uint256 number,uint256 deadline)");
    uint256 private constant HALF_ORDER = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0;
    bytes4 private constant GOOD = 0x1626ba7e;

    address public immutable code; // the code of every vault of our factory

    uint256 public totalSupply;
    mapping(address wallet => uint256) private _balances;
    mapping(uint256 id => Badge) private _badges;
    mapping(address vault => uint256) public numberOf; // goes up with every change, so a signature works once

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);
    event Locked(uint256 tokenId);

    error NotAVault();
    error BadSignature();
    error BadWalletSignature();
    error Expired();
    error AlreadyThere();
    error NoBadge();
    error NotTransferable();

    constructor(address code_) {
        code = code_;
    }

    // ---- What changes a badge. Anyone may send the first two: the signatures count.

    /// Puts the vault's badge in `wallet`, out of the one that has it now. Both agree: the wallet signs `walletDigest`, the vault's owner
    /// `ownerMessage` with the action ("claim", vault, wallet).
    function claim(address vault, address wallet, bytes calldata walletSignature, AgentVault.Approval calldata approval) external {
        uint256 id = uint160(vault);
        uint256 number = numberOf[vault];
        bytes32 ownerKeyHash = _onlyOwner(vault, keccak256(abi.encode("claim", vault, wallet)), approval);
        if (!_signed(wallet, walletDigest(wallet, vault, ownerKeyHash, number, approval.deadline), walletSignature)) revert BadWalletSignature();
        Badge memory old = _badges[id];
        if (old.holder == wallet && old.ownerKeyHash == ownerKeyHash) revert AlreadyThere();
        if (old.holder != address(0)) _remove(id, old.holder);
        _badges[id] = Badge(wallet, uint64(block.timestamp), ownerKeyHash);
        ++_balances[wallet];
        ++totalSupply;
        emit Transfer(address(0), wallet, id);
        emit Locked(id);
    }

    /// The vault's owner takes it back: the action ("drop", vault).
    function drop(address vault, AgentVault.Approval calldata approval) external {
        _onlyOwner(vault, keccak256(abi.encode("drop", vault)), approval);
        _remove(uint160(vault), ownerOf(uint160(vault)));
    }

    /// The wallet that has it doesn't want it any more.
    function giveUp(address vault) external {
        if (ownerOf(uint160(vault)) != msg.sender) revert NoBadge();
        ++numberOf[vault];
        _remove(uint160(vault), msg.sender);
    }

    function ownerMessage(bytes32 action, uint256 number, uint256 deadline) public view returns (bytes memory) {
        return bytes.concat("fizzl-vault-badge/1:", keccak256(abi.encode(block.chainid, address(this), number, deadline, action)));
    }

    /// What the wallet signs (EIP-712), in words that it shows.
    function walletDigest(address wallet, address vault, bytes32 ownerKeyHash, uint256 number, uint256 deadline) public view returns (bytes32) {
        bytes32 domain = keccak256(abi.encode(keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"), keccak256(bytes(name)), keccak256("1"), block.chainid, address(this)));
        return keccak256(abi.encodePacked(hex"1901", domain, keccak256(abi.encode(CLAIM, keccak256(bytes(STATEMENT)), wallet, vault, ownerKeyHash, number, deadline))));
    }

    function _onlyOwner(address vault, bytes32 action, AgentVault.Approval calldata approval) private returns (bytes32 ownerKeyHash) {
        if (block.timestamp > approval.deadline) revert Expired();
        // Only proxies with our factory's code. That doesn't show that the factory made it: who makes one without it can keep a way to its money. So
        // a badge says who signed, and nothing about the money; whether the factory made the vault is in the factory's VaultCreated events.
        if (vault.codehash != keccak256(abi.encodePacked(hex"363d3d373d3d3d363d73", code, hex"5af43d82803e903d91602b57fd5bf3"))) revert NotAVault();
        ownerKeyHash = AgentVault(vault).ownerKeyHash();
        if (keccak256(approval.publicKey) != ownerKeyHash) revert BadSignature();
        if (!MLDSA65.verify(approval.publicKey, approval.signature, ownerMessage(action, numberOf[vault], approval.deadline))) revert BadSignature();
        ++numberOf[vault];
    }

    /// An ordinary wallet's signature, or the yes of a wallet that is a contract (EIP-1271).
    function _signed(address wallet, bytes32 digest, bytes calldata signature) private view returns (bool) {
        if (wallet == address(0)) return false;
        if (signature.length == 65 && uint256(bytes32(signature[32:64])) <= HALF_ORDER && ecrecover(digest, uint8(signature[64]), bytes32(signature[:32]), bytes32(signature[32:64])) == wallet) return true;
        (bool ok, bytes memory out) = wallet.staticcall( // where no contract is, there is no answer
            abi.encodeWithSelector(GOOD, digest, signature)
        );
        return ok && out.length == 32 && bytes32(out) == bytes32(GOOD);
    }

    function _remove(uint256 id, address holder) private {
        delete _badges[id];
        --_balances[holder];
        --totalSupply;
        emit Transfer(holder, address(0), id);
    }

    // ---- Reading

    /// holder 0: no badge. current: the vault still has the owner key that signed for it.
    function badgeOf(address vault) public view returns (address holder, uint64 since, bytes32 ownerKeyHash, bool current) {
        Badge memory b = _badges[uint160(vault)];
        return (b.holder, b.since, b.ownerKeyHash, b.holder != address(0) && AgentVault(vault).ownerKeyHash() == b.ownerKeyHash);
    }

    function ownerOf(uint256 tokenId) public view returns (address holder) {
        holder = _badges[tokenId].holder;
        if (holder == address(0)) revert NoBadge();
    }

    function balanceOf(address wallet) external view returns (uint256) {
        if (wallet == address(0)) revert NoBadge();
        return _balances[wallet];
    }

    function locked(uint256 tokenId) external view returns (bool) {
        ownerOf(tokenId);
        return true;
    }

    function getApproved(uint256 tokenId) external view returns (address) {
        ownerOf(tokenId);
        return address(0);
    }

    function isApprovedForAll(address, address) external pure returns (bool) {
        return false;
    }

    function approve(address, uint256) external pure {
        revert NotTransferable();
    }

    function setApprovalForAll(address, bool) external pure {
        revert NotTransferable();
    }

    function transferFrom(address, address, uint256) external pure {
        revert NotTransferable();
    }

    function safeTransferFrom(address, address, uint256) external pure {
        revert NotTransferable();
    }

    function safeTransferFrom(address, address, uint256, bytes calldata) external pure {
        revert NotTransferable();
    }

    /// ERC-165, ERC-721, its metadata, and ERC-5192.
    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x01ffc9a7 || id == 0x80ac58cd || id == 0x5b5e139f || id == 0xb45a3c0e;
    }

    // ---- What a wallet shows. All of it comes from the chain: no server, nothing to keep alive.

    function tokenURI(uint256 tokenId) external view returns (string memory) {
        address vault = address(uint160(tokenId));
        ownerOf(tokenId);
        (, uint64 since, bytes32 ownerKeyHash, bool current) = badgeOf(vault);
        bytes memory day = _day(since);
        bytes memory where = _hex(bytes.concat(bytes20(vault)));
        bytes memory json = bytes.concat(
            '{"name":"Agent vault ', _short(where), '","description":"On ', day,
            " X Layer checked that this wallet and the owner key of an agent vault had signed for each other. That owner key is post-quantum (ML-DSA-65). This badge can't be transferred. It says nothing about the money or the rules of the vault, and it doesn't make the wallet itself post-quantum.",
            '","external_url":"https://x402-doctor.fizzl.eu/vault#', where
        );
        json = bytes.concat(
            json, '","image":"data:image/svg+xml;base64,', _base64(_picture(_short(where), day, current)),
            '","attributes":[{"trait_type":"Vault","value":"', where,
            '"},{"trait_type":"Owner key","value":"ML-DSA-65"},{"trait_type":"Owner key hash","value":"', _hex(bytes.concat(ownerKeyHash)),
            '"},{"trait_type":"Signed on","value":"', day, '"},{"trait_type":"Still the owner key","value":"', current ? bytes("yes") : bytes("no"), '"}]}'
        );
        return string(bytes.concat("data:application/json;base64,", _base64(json)));
    }

    function _picture(bytes memory vault, bytes memory day, bool current) private pure returns (bytes memory) {
        bytes memory top = bytes.concat(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 600" font-family="Helvetica,Arial,sans-serif" fill="#f4f8f7"><defs><radialGradient id="a" cx=".34" cy=".28" r=".8"><stop offset="0" stop-color="#d6fff0"/><stop offset=".35" stop-color="#61f5c3"/><stop offset="1" stop-color="#0d5a45"/></radialGradient></defs><path fill="#020708" d="M0 0h600v600H0z"/><circle cx="300" cy="236" r="132" fill="url(#a)',
            current ? bytes("") : bytes('" opacity=".3'),
            '"/><g fill="none" stroke="#020708" stroke-width="17" stroke-linecap="round" stroke-linejoin="round"><path d="M262 226v-28a38 38 0 0 1 76 0v28"/><path d="M240 226h120v84H240z" fill="#020708"/></g><circle cx="300" cy="262" r="11" fill="#61f5c3"/><path d="M300 262v24" stroke="#61f5c3" stroke-width="9" stroke-linecap="round"/><circle cx="452" cy="116" r="22" fill="url(#a)"/><circle cx="488" cy="72" r="10" fill="url(#a)"/>'
        );
        return bytes.concat(
            top, '<g text-anchor="middle"><text x="300" y="440" font-size="58" font-weight="700">ML-DSA-65</text><text x="300" y="482" font-size="25" fill="#',
            current ? bytes('61f5c3">post-quantum owner key') : bytes('f7b65c">the owner key has changed since'),
            '</text><text x="300" y="532" font-size="22" fill="#a9b8b4">agent vault ', vault, '</text><text x="300" y="562" font-size="18" fill="#a9b8b4">X Layer, ', day, "</text></g></svg>"
        );
    }

    /// 0x1234…abcd, out of the whole address in hex.
    function _short(bytes memory address_) private pure returns (bytes memory out) {
        out = new bytes(13);
        for (uint256 i; i < 6; ++i) out[i] = address_[i];
        (out[6], out[7], out[8]) = (0xe2, 0x80, 0xa6);
        for (uint256 i; i < 4; ++i) out[9 + i] = address_[38 + i];
    }

    function _hex(bytes memory data) private pure returns (bytes memory out) {
        out = new bytes(2 + 2 * data.length);
        (out[0], out[1]) = ("0", "x");
        for (uint256 i; i < data.length; ++i) {
            out[2 + 2 * i] = bytes16("0123456789abcdef")[uint8(data[i]) >> 4];
            out[3 + 2 * i] = bytes16("0123456789abcdef")[uint8(data[i]) & 15];
        }
    }

    /// 2027-01-03, in UTC (days to a date: Howard Hinnant's civil_from_days).
    function _day(uint256 time) private pure returns (bytes memory out) {
        uint256 z = time / 1 days + 719468;
        uint256 doe = z % 146097;
        uint256 yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
        uint256 doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        uint256 mp = (5 * doy + 2) / 153;
        uint256 month = mp < 10 ? mp + 3 : mp - 9;
        uint256 n = (yoe + z / 146097 * 400 + (month <= 2 ? 1 : 0)) * 10000 + month * 100 + doy - (153 * mp + 2) / 5 + 1;
        out = new bytes(10);
        for (uint256 i = 10; i > 0; --i) {
            if (i == 5 || i == 8) out[i - 1] = "-";
            else (out[i - 1], n) = (bytes1(uint8(48 + n % 10)), n / 10);
        }
    }

    function _base64(bytes memory data) private pure returns (bytes memory out) {
        bytes memory letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        out = new bytes((data.length + 2) / 3 * 4);
        uint256 j;
        for (uint256 i; i < data.length; i += 3) {
            uint256 n = uint256(uint8(data[i])) << 16;
            if (i + 1 < data.length) n |= uint256(uint8(data[i + 1])) << 8;
            if (i + 2 < data.length) n |= uint8(data[i + 2]);
            out[j++] = letters[n >> 18];
            out[j++] = letters[n >> 12 & 63];
            out[j++] = i + 1 < data.length ? letters[n >> 6 & 63] : bytes1("=");
            out[j++] = i + 2 < data.length ? letters[n & 63] : bytes1("=");
        }
    }
}

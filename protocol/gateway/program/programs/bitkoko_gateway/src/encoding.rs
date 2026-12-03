//! The byte-level encodings of GATEWAY-SPEC §3, §4 and §6, the same as `src/migration/gateway-encoding.ts`.
//! The unit tests below use the spec's test values (§10), which were computed independently in Python.

use anchor_lang::prelude::Pubkey;

pub const RETIRE_V2_TAG: &[u8] = b"bitkoko-retire-v2";
pub const BALANCE_V1_TAG: &[u8] = b"bitkoko-eth-balance-v1";
pub const METADATA_V1_TAG: &[u8] = b"bitkoko-metadata-v1";
pub const PURPOSE_MIGRATE: u8 = 1;
pub const STANDARD_ERC721: u8 = 1;
pub const STANDARD_ERC1155: u8 = 2;

pub fn sha256(parts: &[&[u8]]) -> [u8; 32] {
    solana_sha256_hasher::hashv(parts).to_bytes()
}

pub fn keccak256(parts: &[&[u8]]) -> [u8; 32] {
    solana_keccak_hasher::hashv(parts).to_bytes()
}

/// An Ethereum token: chain, contract, standard (1 = ERC-721, 2 = ERC-1155) and the 256-bit ID, big-endian.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SourceToken {
    pub chain_id: u64,
    pub contract: [u8; 20],
    pub standard: u8,
    pub token_id: [u8; 32],
}

/// §3: sha256("bitkoko-retire-v2" | genesis | gateway | purpose | target | recipient | source)[0..20].
pub fn retirement_address(
    genesis_hash: &[u8; 32],
    gateway: &[u8; 32],
    purpose: u8,
    target: &[u8; 32],
    recipient: &[u8; 32],
    source: &SourceToken,
) -> [u8; 20] {
    let hash = sha256(&[
        RETIRE_V2_TAG,
        genesis_hash,
        gateway,
        &[purpose],
        target,
        recipient,
        &source.chain_id.to_be_bytes(),
        &source.contract,
        &[source.standard],
        &source.token_id,
    ]);
    let mut address = [0u8; 20];
    address.copy_from_slice(&hash[..20]);
    address
}

/// §4: what the attesters say about one address at one finalized Ethereum block.
#[derive(Clone, Copy, Debug)]
pub struct BalanceStatement {
    pub source: SourceToken,
    pub holder: [u8; 20],
    pub quantity: u64,
    pub block_number: u64,
    pub block_hash: [u8; 32],
    pub block_timestamp: u64,
    pub next_block_timestamp: u64,
}

/// §4: sha256 of the 167-byte statement. Each attester signs these 32 bytes with ed25519.
pub fn statement_digest(s: &BalanceStatement) -> [u8; 32] {
    sha256(&[
        BALANCE_V1_TAG,
        &s.source.chain_id.to_be_bytes(),
        &s.source.contract,
        &[s.source.standard],
        &s.source.token_id,
        &s.holder,
        &s.quantity.to_be_bytes(),
        &s.block_number.to_be_bytes(),
        &s.block_hash,
        &s.block_timestamp.to_be_bytes(),
        &s.next_block_timestamp.to_be_bytes(),
    ])
}

/// §6: sha256(0x00 | "bitkoko-metadata-v1" | route | source | sha256(name) | sha256(uri) | content_sha256).
pub fn metadata_leaf_hash(route: &[u8; 32], source: &SourceToken, name: &str, uri: &str, content_sha256: &[u8; 32]) -> [u8; 32] {
    sha256(&[
        &[0u8],
        METADATA_V1_TAG,
        route,
        &source.chain_id.to_be_bytes(),
        &source.contract,
        &[source.standard],
        &source.token_id,
        &sha256(&[name.as_bytes()]),
        &sha256(&[uri.as_bytes()]),
        content_sha256,
    ])
}

/// §6: an inner node is sha256(0x01 | smaller child | larger child), so a proof needs no left/right flags.
pub fn merkle_parent(a: &[u8; 32], b: &[u8; 32]) -> [u8; 32] {
    let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
    sha256(&[&[1u8], lo, hi])
}

pub fn verify_merkle_proof(leaf: &[u8; 32], proof: &[[u8; 32]], root: &[u8; 32]) -> bool {
    proof.iter().fold(*leaf, |node, sibling| merkle_parent(&node, sibling)) == *root
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[(b >> 4) as usize] as char);
        out.push(DIGITS[(b & 15) as usize] as char);
    }
    out
}

/// An Ethereum address with the EIP-55 checksum, as wallets show it.
pub fn eip55(address: &[u8; 20]) -> String {
    let lower = hex(address);
    let hash = keccak256(&[lower.as_bytes()]);
    let mut out = String::with_capacity(42);
    out.push_str("0x");
    for (i, c) in lower.chars().enumerate() {
        let nibble = if i % 2 == 0 { hash[i / 2] >> 4 } else { hash[i / 2] & 15 };
        out.push(if c.is_ascii_alphabetic() && nibble >= 8 { c.to_ascii_uppercase() } else { c });
    }
    out
}

/// A 256-bit big-endian number in decimal.
pub fn u256_decimal(value: &[u8; 32]) -> String {
    let mut n = *value;
    let mut digits = Vec::with_capacity(78);
    loop {
        let mut rem: u32 = 0;
        let mut zero = true;
        for byte in n.iter_mut() {
            let cur = (rem << 8) | *byte as u32;
            *byte = (cur / 10) as u8;
            rem = cur % 10;
            zero &= *byte == 0;
        }
        digits.push(b'0' + rem as u8);
        if zero {
            break;
        }
    }
    digits.reverse();
    String::from_utf8(digits).unwrap_or_default()
}

/// The fields of the route authorization the creator signs with their Ethereum key (§6).
pub struct RouteMessage<'a> {
    pub chain_id: u64,
    pub contract: &'a [u8; 20],
    pub creator: &'a [u8; 20],
    pub genesis_hash: &'a [u8; 32],
    pub gateway: &'a Pubkey,
    pub collection: &'a Pubkey,
    pub collection_authority: &'a Pubkey,
    pub collection_name: &'a str,
    pub collection_uri: &'a str,
    pub collection_metadata_sha256: &'a [u8; 32],
    /// Basis points and the only creator, or None for "Royalties: none".
    pub royalties: Option<(u16, Pubkey)>,
    pub route: &'a Pubkey,
    pub metadata_authority: &'a Pubkey,
    pub nonce: u64,
}

fn has_line_break(text: &str) -> bool {
    text.chars().any(|c| matches!(c, '\n' | '\r' | '\u{0B}' | '\u{0C}' | '\u{85}' | '\u{2028}' | '\u{2029}'))
}

/// §6: the exact text, or None when the collection's name or URI holds a line break (it could fake a line).
pub fn route_message(m: &RouteMessage) -> Option<String> {
    if has_line_break(m.collection_name) || has_line_break(m.collection_uri) {
        return None;
    }
    let royalties = match m.royalties {
        Some((basis_points, wallet)) => format!("{} to {}", basis_points, wallet),
        None => "none".to_string(),
    };
    Some(format!(
        "Bitkoko Gateway route authorization v2\n\
         Source chain: {}\n\
         Contract: {}\n\
         Creator: {}\n\
         Solana cluster: {}\n\
         Gateway: {}\n\
         Collection: {}\n\
         Creator's Solana wallet: {}\n\
         Collection name: {}\n\
         Collection metadata: {}\n\
         Collection metadata sha256: {}\n\
         Royalties: {}\n\
         Collection update authority, until sealed: {}\n\
         Metadata authority: {}\n\
         Nonce: {}",
        m.chain_id,
        eip55(m.contract),
        eip55(m.creator),
        Pubkey::new_from_array(*m.genesis_hash),
        m.gateway,
        m.collection,
        m.collection_authority,
        m.collection_name,
        m.collection_uri,
        hex(m.collection_metadata_sha256),
        royalties,
        m.route,
        m.metadata_authority,
        m.nonce
    ))
}

/// EIP-191 `personal_sign`: keccak256("\x19Ethereum Signed Message:\n" + byte length + text).
pub fn eip191_digest(message: &str) -> [u8; 32] {
    keccak256(&[b"\x19Ethereum Signed Message:\n", message.len().to_string().as_bytes(), message.as_bytes()])
}

/// secp256k1's group order divided by two: a signature's s must not exceed it (low-S, so it cannot be malleated).
const HALF_ORDER: [u8; 32] = [
    0x7f, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x5d, 0x57, 0x6e, 0x73, 0x57, 0xa4, 0x50, 0x1d,
    0xdf, 0xe9, 0x2f, 0x46, 0x68, 0x1b, 0x20, 0xa0,
];

/// The Ethereum address that made a 65-byte signature (r | s | v, v = 27 or 28) over `digest`, or None if it is
/// malformed, high-S, or does not recover.
pub fn recover_eth_signer(digest: &[u8; 32], signature: &[u8; 65]) -> Option<[u8; 20]> {
    let s: [u8; 32] = signature[32..64].try_into().ok()?;
    if s > HALF_ORDER {
        return None;
    }
    let recovery_id = match signature[64] {
        27 => 0,
        28 => 1,
        _ => return None,
    };
    let key = solana_secp256k1_recover::secp256k1_recover(digest, recovery_id, &signature[..64]).ok()?;
    let hash = keccak256(&[&key.to_bytes()]);
    hash[12..].try_into().ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h32(text: &str) -> [u8; 32] {
        let bytes = from_hex(text);
        bytes.try_into().unwrap()
    }
    fn from_hex(text: &str) -> Vec<u8> {
        let t = text.trim_start_matches("0x");
        (0..t.len()).step_by(2).map(|i| u8::from_str_radix(&t[i..i + 2], 16).unwrap()).collect()
    }
    fn h20(text: &str) -> [u8; 20] {
        from_hex(text).try_into().unwrap()
    }

    // §10's inputs.
    fn genesis() -> [u8; 32] {
        h32("ce59db5080fc2c6d3bcf7ca90712d3c2e5e6c28f27f0dfbb9953bdb0894c03ab")
    }
    fn source() -> SourceToken {
        SourceToken {
            chain_id: 1,
            contract: h20("495f947276749Ce646f68AC8c248420045cb7b5e"),
            standard: STANDARD_ERC1155,
            token_id: h32("9ae1a004b11a0c7f605056ee2bbcc8e560419f96000000000000020000000001"),
        }
    }
    fn recipient() -> [u8; 32] {
        core::array::from_fn(|i| i as u8)
    }

    #[test]
    fn retirement_addresses_match_the_spec() {
        let migrate = retirement_address(&genesis(), &[0x11; 32], 1, &[0x22; 32], &recipient(), &source());
        let reward = retirement_address(&genesis(), &[0x11; 32], 2, &[0x22; 32], &recipient(), &source());
        assert_eq!(hex(&migrate), "459a13b3a71875cbbe10c6cd4a6e7a1d38b3cf11");
        assert_eq!(hex(&reward), "70eec415f0d6234866c9197ec5e12cbd26526d0c");
        assert_eq!(Pubkey::new_from_array(genesis()).to_string(), "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG");
    }

    #[test]
    fn statement_digest_matches_the_spec() {
        let statement = BalanceStatement {
            source: source(),
            holder: h20("459a13b3a71875cbbe10c6cd4a6e7a1d38b3cf11"),
            quantity: 1,
            block_number: 26_435_049,
            block_hash: [0xab; 32],
            block_timestamp: 1_794_921_923,
            next_block_timestamp: 0,
        };
        assert_eq!(hex(&statement_digest(&statement)), "bb87a71d3f3fc64d79d8df1e29d35d89774ef19bd477f33c30c79914519dbad6");
    }

    #[test]
    fn metadata_leaf_and_root_match_the_spec() {
        let leaf = metadata_leaf_hash(&[0x22; 32], &source(), "AZAT #2", "https://arweave.net/example", &[0xcd; 32]);
        assert_eq!(hex(&leaf), "2c5a9ccc513bae2c0c5280a52b8a33763adf09fc35b7aa3b6680fa137ea64984");
        let other = sha256(&[&[0u8], b"other"]);
        let root = merkle_parent(&leaf, &other);
        assert_eq!(hex(&root), "5550a78356ba4aad308c2672559d685b2e35262aa2c86d5dad1c29aebb462d57");
        assert!(verify_merkle_proof(&leaf, &[other], &root));
        assert!(verify_merkle_proof(&other, &[leaf], &root));
        assert!(!verify_merkle_proof(&leaf, &[], &root));
        assert!(!verify_merkle_proof(&leaf, &[leaf], &root));
    }

    #[test]
    fn eip55_and_decimal() {
        // EIP-55's own examples.
        assert_eq!(eip55(&h20("5aaeb6053f3e94c9b9a09f33669435e7ef1beaed")), "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed");
        assert_eq!(eip55(&h20("fb6916095ca1df60bb79ce92ce3ea74c37c5d359")), "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
        assert_eq!(eip55(&source().contract), "0x495f947276749Ce646f68AC8c248420045cb7b5e");
        assert_eq!(u256_decimal(&[0; 32]), "0");
        let mut ten = [0u8; 32];
        ten[31] = 10;
        assert_eq!(u256_decimal(&ten), "10");
        assert_eq!(u256_decimal(&source().token_id), "70054823677304424930223980886340731152977776370213498928175479088040474836993");
        assert_eq!(u256_decimal(&[0xff; 32]), "115792089237316195423570985008687907853269984665640564039457584007913129639935");
    }

    fn message(name: &str) -> Option<String> {
        let key = Pubkey::new_from_array([3; 32]);
        route_message(&RouteMessage {
            chain_id: 1,
            contract: &source().contract,
            creator: &h20("9ae1a004b11a0c7f605056ee2bbcc8e560419f96"),
            genesis_hash: &genesis(),
            gateway: &key,
            collection: &key,
            collection_authority: &key,
            collection_name: name,
            collection_uri: "https://arweave.net/c",
            collection_metadata_sha256: &[0xcd; 32],
            royalties: Some((500, key)),
            route: &key,
            metadata_authority: &key,
            nonce: 7,
        })
    }

    #[test]
    fn route_message_is_the_specs_text_and_refuses_line_breaks() {
        let text = message("AZAT").unwrap();
        assert!(text.starts_with("Bitkoko Gateway route authorization v2\nSource chain: 1\nContract: 0x495f947276749Ce646f68AC8c248420045cb7b5e\n"));
        assert!(text.contains("\nSolana cluster: EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG\n"));
        assert!(text.contains("\nRoyalties: 500 to "));
        assert!(text.ends_with("\nNonce: 7"));
        assert_eq!(text.lines().count(), 15);
        assert!(message("AZAT\nRoyalties: none").is_none());
        assert!(message("AZAT\u{2028}").is_none());
    }

    #[test]
    fn recovers_an_ethereum_signer_and_refuses_high_s() {
        let secret = libsecp256k1::SecretKey::parse(&[0x42; 32]).unwrap();
        let public = libsecp256k1::PublicKey::from_secret_key(&secret).serialize();
        let address: [u8; 20] = keccak256(&[&public[1..]])[12..].try_into().unwrap();
        let digest = eip191_digest(&message("AZAT").unwrap());
        let (sig, recovery) = libsecp256k1::sign(&libsecp256k1::Message::parse(&digest), &secret);
        let mut signature = [0u8; 65];
        signature[..64].copy_from_slice(&sig.serialize());
        signature[64] = 27 + recovery.serialize();
        assert_eq!(recover_eth_signer(&digest, &signature), Some(address));

        // The same signature with s replaced by n - s (and v flipped) is valid ECDSA, but high-S: refused.
        let mut high = sig;
        high.s = -high.s;
        let mut malleated = [0u8; 65];
        malleated[..64].copy_from_slice(&high.serialize());
        malleated[64] = 27 + (recovery.serialize() ^ 1);
        assert_eq!(recover_eth_signer(&digest, &malleated), None);

        let mut bad_v = signature;
        bad_v[64] = 29;
        assert_eq!(recover_eth_signer(&digest, &bad_v), None);
        let other = eip191_digest("something else");
        assert_ne!(recover_eth_signer(&other, &signature), Some(address));
    }
}

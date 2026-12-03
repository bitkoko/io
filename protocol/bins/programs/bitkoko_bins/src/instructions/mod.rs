// Each module exports its own `handler`; lib.rs always calls them by module path.
#![allow(ambiguous_glob_reexports)]

pub mod activate_bin;
pub mod close_campaign;
pub mod create_permit;
pub mod create_token_permit;
pub mod init_config;
pub mod redeem_bin;
pub mod replace_permit;
pub mod replace_token_permit;
pub mod retire_and_reward;
pub mod retire_metadata_nft;
pub mod retire_tokens;
pub mod return_unclaimed_bin;
pub mod revoke_permit;
pub mod revoke_token_permit;
pub mod set_pause;

pub use activate_bin::*;
pub use close_campaign::*;
pub use create_permit::*;
pub use create_token_permit::*;
pub use init_config::*;
pub use redeem_bin::*;
pub use replace_permit::*;
pub use replace_token_permit::*;
pub use retire_and_reward::*;
pub use retire_metadata_nft::*;
pub use retire_tokens::*;
pub use return_unclaimed_bin::*;
pub use revoke_permit::*;
pub use revoke_token_permit::*;
pub use set_pause::*;

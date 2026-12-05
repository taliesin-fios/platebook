// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! TLS for the server's outgoing connections: Postgres, SMTP, AI providers,
//! Stripe and recipe import all go through rustls with this one provider.
//!
//! The provider is aws-lc-rs with rustls' `prefer-post-quantum` feature, so
//! the first key share offered is the hybrid X25519MLKEM768 (X25519 combined
//! with ML-KEM-768, FIPS 203). A recording of today's traffic then can't be
//! decrypted later by a quantum computer ("harvest now, decrypt later"),
//! while X25519 keeps it at least as strong as before. Servers that don't
//! support the hybrid group fall back to X25519 or P-256 in the same
//! handshake.
//!
//! Incoming HTTPS is terminated by the reverse proxy in front of Platebook;
//! see docs/SELF_HOSTING.md for turning the same group on there.

use rustls::NamedGroup;
use rustls::crypto::CryptoProvider;

/// The key exchange group offered first.
pub const PREFERRED_GROUP: NamedGroup = NamedGroup::X25519MLKEM768;

/// The provider every rustls client in the process uses.
pub fn provider() -> CryptoProvider {
    rustls::crypto::aws_lc_rs::default_provider()
}

/// Installs [`provider`] as the process default. Call once at startup, before
/// any connection is made; later calls do nothing.
pub fn install_crypto_provider() {
    // Err only means a provider is already installed.
    let _ = provider().install_default();
}

/// A reqwest client builder on [`provider`]. reqwest is built without a
/// provider of its own, so every HTTP client must start here (tests and CLI
/// commands don't pass through `main`).
pub fn http_client_builder() -> reqwest::ClientBuilder {
    install_crypto_provider();
    reqwest::Client::builder()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefers_hybrid_post_quantum_key_exchange() {
        let groups: Vec<NamedGroup> = provider().kx_groups.iter().map(|g| g.name()).collect();
        assert_eq!(groups.first(), Some(&PREFERRED_GROUP), "{groups:?}");
        // Classical groups stay available for servers without ML-KEM.
        assert!(groups.contains(&NamedGroup::X25519), "{groups:?}");
    }

    #[test]
    fn installed_default_is_the_post_quantum_provider() {
        install_crypto_provider();
        install_crypto_provider(); // idempotent
        let installed = CryptoProvider::get_default().expect("installed");
        assert_eq!(installed.kx_groups[0].name(), PREFERRED_GROUP);
    }
}

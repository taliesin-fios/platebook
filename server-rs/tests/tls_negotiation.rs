// SPDX-License-Identifier: LicenseRef-PolyForm-Shield-1.0.0
// Copyright (c) 2026 taliesin-fios. Platebook: https://github.com/taliesin-fios/platebook

//! Real TLS handshakes for the outgoing clients (src/tls.rs): which key
//! exchange is actually negotiated, not just which one is offered first.
//!
//! Local rustls servers on 127.0.0.1 accept only the hybrid post-quantum
//! group, only classical X25519, or both; each records the group it
//! negotiated. The clients are the app's own: the reqwest builder every HTTP
//! client starts from (Resend, Stripe, AI providers, recipe import) and
//! lettre's SMTP transport. Certificates come from a throwaway CA generated
//! for each run. Nothing leaves the machine.

use std::sync::{Arc, Mutex};

use lettre::transport::smtp::client::{Certificate, Tls, TlsParameters};
use lettre::{AsyncSmtpTransport, Tokio1Executor};
use rcgen::{BasicConstraints, CertificateParams, IsCa, KeyPair};
use rustls::NamedGroup;
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::TcpListener;
use tokio_rustls::TlsAcceptor;

const HYBRID: NamedGroup = NamedGroup::X25519MLKEM768;

/// A throwaway CA and a `localhost` certificate it signed.
struct TestPki {
    ca_pem: String,
    leaf_der: CertificateDer<'static>,
    leaf_key: PrivateKeyDer<'static>,
}

fn test_pki() -> TestPki {
    let ca_key = KeyPair::generate().unwrap();
    let mut ca_params = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    let ca = ca_params.self_signed(&ca_key).unwrap();

    let leaf_key = KeyPair::generate().unwrap();
    let leaf = CertificateParams::new(vec!["localhost".to_string()])
        .unwrap()
        .signed_by(&leaf_key, &ca, &ca_key)
        .unwrap();
    TestPki {
        ca_pem: ca.pem(),
        leaf_der: leaf.der().clone(),
        leaf_key: PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
    }
}

#[derive(Clone, Copy)]
enum Speak {
    Http,
    Smtp,
}

/// A TLS server on 127.0.0.1 that only supports `groups`. Returns its port
/// and the group each accepted handshake negotiated (`None` if it failed).
async fn tls_server(
    pki: &TestPki,
    groups: &[NamedGroup],
    speak: Speak,
) -> (u16, Arc<Mutex<Vec<Option<NamedGroup>>>>) {
    let mut provider = chef_server::tls::provider();
    // Keep exactly `groups`, in that order (the server's preference order).
    let all = std::mem::take(&mut provider.kx_groups);
    provider.kx_groups = groups
        .iter()
        .filter_map(|want| all.iter().find(|g| g.name() == *want).copied())
        .collect();
    assert_eq!(
        provider.kx_groups.len(),
        groups.len(),
        "the provider must support every group the test server offers"
    );
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(vec![pki.leaf_der.clone()], pki.leaf_key.clone_key())
        .unwrap();
    let acceptor = TlsAcceptor::from(Arc::new(config));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<Option<NamedGroup>>>> = Arc::default();
    let log = seen.clone();
    tokio::spawn(async move {
        while let Ok((tcp, _)) = listener.accept().await {
            let (acceptor, log) = (acceptor.clone(), log.clone());
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(tcp).await else {
                    log.lock().unwrap().push(None);
                    return;
                };
                let group = tls
                    .get_ref()
                    .1
                    .negotiated_key_exchange_group()
                    .map(|g| g.name());
                log.lock().unwrap().push(group);
                match speak {
                    Speak::Http => {
                        let mut buf = [0u8; 4096];
                        let mut got = Vec::new();
                        while !got.windows(4).any(|w| w == b"\r\n\r\n") {
                            match tls.read(&mut buf).await {
                                Ok(0) | Err(_) => return,
                                Ok(n) => got.extend_from_slice(&buf[..n]),
                            }
                        }
                        let _ = tls
                            .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                            .await;
                        let _ = tls.shutdown().await;
                    }
                    Speak::Smtp => {
                        let (r, mut w) = tokio::io::split(tls);
                        let mut lines = BufReader::new(r).lines();
                        let _ = w.write_all(b"220 localhost ESMTP test\r\n").await;
                        while let Ok(Some(line)) = lines.next_line().await {
                            let cmd = line.to_ascii_uppercase();
                            let reply: &[u8] = if cmd.starts_with("EHLO") {
                                b"250-localhost\r\n250 8BITMIME\r\n"
                            } else if cmd.starts_with("QUIT") {
                                let _ = w.write_all(b"221 bye\r\n").await;
                                return;
                            } else {
                                b"250 OK\r\n"
                            };
                            if w.write_all(reply).await.is_err() {
                                return;
                            }
                        }
                    }
                }
            });
        }
    });
    (port, seen)
}

/// The app's HTTP client, trusting the test CA as well as the usual roots.
fn app_http_client(pki: &TestPki) -> reqwest::Client {
    chef_server::tls::http_client_builder()
        .add_root_certificate(reqwest::Certificate::from_pem(pki.ca_pem.as_bytes()).unwrap())
        // Straight to 127.0.0.1, whatever HTTPS_PROXY the machine has.
        .no_proxy()
        .build()
        .unwrap()
}

async fn http_get_group(groups: &[NamedGroup]) -> NamedGroup {
    let pki = test_pki();
    let (port, seen) = tls_server(&pki, groups, Speak::Http).await;
    let res = app_http_client(&pki)
        .get(format!("https://localhost:{port}/"))
        .send()
        .await
        .expect("the app's HTTP client connects");
    assert_eq!(res.status(), 200);
    assert_eq!(res.text().await.unwrap(), "ok");
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 1, "one connection: {seen:?}");
    seen[0].expect("handshake negotiated a group")
}

#[tokio::test]
async fn http_client_negotiates_hybrid_post_quantum_with_a_pq_only_server() {
    // A server that accepts nothing but X25519MLKEM768: the client must
    // support it, or the handshake fails.
    assert_eq!(http_get_group(&[HYBRID]).await, HYBRID);
}

#[tokio::test]
async fn http_client_picks_hybrid_when_the_server_supports_both() {
    // The server prefers classical (listed first), but rustls servers follow
    // the client's order, and the client's first key share is the hybrid one,
    // so that's what an ordinary modern server ends up using.
    assert_eq!(http_get_group(&[NamedGroup::X25519, HYBRID]).await, HYBRID);
}

#[tokio::test]
async fn http_client_falls_back_to_x25519_for_a_classical_server() {
    // Servers without ML-KEM keep working: the handshake falls back to X25519.
    assert_eq!(
        http_get_group(&[NamedGroup::X25519]).await,
        NamedGroup::X25519
    );
}

/// lettre over implicit TLS, the way the app's transport is built (the TLS
/// provider is the one installed at startup).
async fn smtp_group(groups: &[NamedGroup]) -> NamedGroup {
    chef_server::tls::install_crypto_provider();
    let pki = test_pki();
    let (port, seen) = tls_server(&pki, groups, Speak::Smtp).await;
    let params = TlsParameters::builder("localhost".to_string())
        .add_root_certificate(Certificate::from_pem(pki.ca_pem.as_bytes()).unwrap())
        .build_rustls()
        .unwrap();
    let transport: AsyncSmtpTransport<Tokio1Executor> =
        AsyncSmtpTransport::<Tokio1Executor>::builder_dangerous("localhost")
            .port(port)
            .tls(Tls::Wrapper(params))
            .timeout(Some(std::time::Duration::from_secs(10)))
            .build();
    assert!(
        transport
            .test_connection()
            .await
            .expect("SMTP over TLS connects"),
        "the SMTP server accepted the session"
    );
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 1, "one connection: {seen:?}");
    seen[0].expect("handshake negotiated a group")
}

#[tokio::test]
async fn smtp_client_negotiates_hybrid_post_quantum() {
    assert_eq!(smtp_group(&[NamedGroup::X25519, HYBRID]).await, HYBRID);
}

#[tokio::test]
async fn smtp_client_falls_back_to_x25519_for_a_classical_server() {
    assert_eq!(smtp_group(&[NamedGroup::X25519]).await, NamedGroup::X25519);
}

#[tokio::test]
async fn pq_only_test_server_rejects_a_classical_only_client() {
    // Control for the tests above: the hybrid-only server really refuses a
    // client that can't do ML-KEM, so a passing PQ-only test means the app's
    // client negotiated it rather than the server quietly allowing X25519.
    let pki = test_pki();
    let (port, seen) = tls_server(&pki, &[HYBRID], Speak::Http).await;
    let mut provider = chef_server::tls::provider();
    provider
        .kx_groups
        .retain(|g| g.name() == NamedGroup::X25519);
    let mut roots = rustls::RootCertStore::empty();
    let ca = ca_der(&pki.ca_pem);
    roots.add(ca).unwrap();
    let config = rustls::ClientConfig::builder_with_provider(Arc::new(provider))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_root_certificates(roots)
        .with_no_client_auth();
    let tcp = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let result = tokio_rustls::TlsConnector::from(Arc::new(config))
        .connect("localhost".try_into().unwrap(), tcp)
        .await;
    assert!(
        result.is_err(),
        "a classical-only client must not get through"
    );
    // Give the server task a moment to record the failed handshake.
    for _ in 0..50 {
        if !seen.lock().unwrap().is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    assert_eq!(seen.lock().unwrap().clone(), vec![None]);
}

/// The CA certificate from its PEM text.
fn ca_der(pem: &str) -> CertificateDer<'static> {
    use rustls::pki_types::pem::PemObject;
    CertificateDer::from_pem_slice(pem.as_bytes()).unwrap()
}

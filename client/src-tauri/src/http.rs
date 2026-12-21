pub fn client_builder(user_agent: &str) -> reqwest::ClientBuilder {
    let builder = reqwest::Client::builder().user_agent(user_agent);
    // reqwest 0.13's rustls backend uses rustls-platform-verifier by default, which on
    // Android requires native JNI initialization that this app does not provide.
    // Use the bundled Mozilla root certificates there instead.
    #[cfg(target_os = "android")]
    let builder = builder.tls_certs_only(
        webpki_root_certs::TLS_SERVER_ROOT_CERTS
            .iter()
            .filter_map(|cert| reqwest::Certificate::from_der(cert.as_ref()).ok()),
    );
    builder
}

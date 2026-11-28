use super::super::tests::{inspected, root, tunnel_fixture};
use super::*;
const A: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OLD: &str = "http://127.0.0.1:1";
fn registry(root: &std::path::Path, create: bool) -> environments::Registry {
    if create {
        drop(
            environments::Registry::new(root.into(), Arc::new(tokio::sync::Mutex::new(())))
                .unwrap(),
        );
        private_write(&root.join("environments/registry.json"), &serde_json::to_vec(&json!({
            "version":1,"legacyMutationsRetired":false,"selectedEnvironmentId":A,"environments":{
                A:{"environmentId":A,"label":"Owner A","routes":[OLD,"https://manual.example"],"activeRoute":OLD},
                B:{"environmentId":B,"label":"Owner B","routes":["https://other.example"],"activeRoute":"https://other.example"}
            }
        })).unwrap()).unwrap();
    }
    let mut registry =
        environments::Registry::new(root.into(), Arc::new(tokio::sync::Mutex::new(()))).unwrap();
    registry.fixture_identity = true;
    environments::tests::identify(&registry.get(A).unwrap());
    registry
}
fn binding(registry: &environments::Registry) -> environments::SshBinding {
    registry
        .ssh_bindings()
        .unwrap()
        .into_iter()
        .find(|(id, _)| id == A)
        .unwrap()
        .1
}
fn metadata(root: &std::path::Path) -> Value {
    serde_json::from_slice(&fs::read(root.join("environments/registry.json")).unwrap()).unwrap()
}
#[test]
fn saved_ssh_restart_recovers_without_inspection_installation_or_enrollment() {
    tauri::async_runtime::block_on(async {
        let dir = root();
        let mut setup = Setup::new(dir.clone()).unwrap();
        let entry = inspected(&setup, A);
        tunnel_fixture(&mut setup, A);
        setup.persist(&setup.inner.lock().unwrap()).unwrap();
        let registry = registry(&dir, true);
        let other = metadata(&dir)["environments"][B].clone();
        setup.restore_bindings(&registry).unwrap();
        assert!(!registry.route_available(A));
        assert!(
            registry
                .get(A)
                .unwrap()
                .prepare_request("v1/query", json!({"type":"snapshot"}), true)
                .is_err(),
            "Never send signed requests to the stale saved port"
        );
        let recovery = dir.join(format!("environments/{A}/pending.enc"));
        fs::write(&recovery, b"preserve recovery bytes even when unreadable").unwrap();
        let first = binding(&registry);
        assert!(setup.recover_saved(&registry, A, &first).await.unwrap());
        let first_route = binding(&registry).route;
        assert_ne!(first_route, OLD);
        assert!(registry.route_available(A));
        assert_eq!(metadata(&dir)["selectedEnvironmentId"], A);
        assert_eq!(metadata(&dir)["environments"][B], other);
        assert_eq!(
            metadata(&dir)["environments"][A]["routes"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        assert_eq!(metadata(&dir)["environments"][A]["label"], "Owner A");
        assert!(
            !setup
                .recover_saved(&registry, A, &binding(&registry))
                .await
                .unwrap(),
            "Healthy routes do not churn"
        );
        setup.close();
        drop(setup);
        drop(registry);
        let mut setup = Setup::new(dir.clone()).unwrap();
        tunnel_fixture(&mut setup, A);
        let registry = self::registry(&dir, false);
        assert!(!registry.route_available(A));
        assert!(setup
            .recover_saved(&registry, A, &binding(&registry))
            .await
            .unwrap());
        assert_ne!(binding(&registry).route, first_route);
        assert_eq!(
            metadata(&dir)["environments"][A]["routes"]
                .as_array()
                .unwrap()
                .len(),
            2,
            "Ephemeral ports are replaced, not accumulated"
        );
        assert_eq!(
            fs::read(&recovery).unwrap(),
            b"preserve recovery bytes even when unreadable"
        );
        assert_eq!(
            setup.inner.lock().unwrap().entries[&entry.id]
                .inspection
                .as_ref()
                .unwrap()
                .environment
                .as_ref()
                .unwrap()
                .environment_id,
            A
        );
        let log = fs::read_to_string(setup.directory.join("fixture-requests")).unwrap();
        assert!(log
            .lines()
            .all(|line| serde_json::from_str::<Value>(line).unwrap()["type"] == "environment"));
        setup.close();
        fs::remove_dir_all(dir).unwrap();
    });
}
#[test]
fn dropped_tunnels_recover_and_explicit_pause_survives_restart() {
    tauri::async_runtime::block_on(async {
        let dir = root();
        let mut setup = Setup::new(dir.clone()).unwrap();
        let entry = inspected(&setup, A);
        tunnel_fixture(&mut setup, A);
        let registry = registry(&dir, true);
        setup.restore_bindings(&registry).unwrap();
        setup
            .recover_saved(&registry, A, &binding(&registry))
            .await
            .unwrap();
        let first_route = binding(&registry).route;
        {
            let mut inner = setup.inner.lock().unwrap();
            let child = inner.tunnels.get_mut(&entry.id).unwrap();
            child.kill().unwrap();
            child.wait().unwrap();
        }
        setup
            .recover_saved(&registry, A, &binding(&registry))
            .await
            .unwrap();
        assert_ne!(binding(&registry).route, first_route);
        registry.ssh_policy(A, true).unwrap();
        setup.pause_route(&entry.id).unwrap();
        assert!(!registry.route_available(A));
        assert!(!setup
            .recover_saved(&registry, A, &binding(&registry))
            .await
            .unwrap());
        assert!(setup.inner.lock().unwrap().tunnels.is_empty());
        setup.close();
        drop(setup);
        drop(registry);
        let mut setup = Setup::new(dir.clone()).unwrap();
        tunnel_fixture(&mut setup, A);
        let registry = self::registry(&dir, false);
        setup.restore_bindings(&registry).unwrap();
        assert!(binding(&registry).paused);
        assert_eq!(registry.lifecycle(A).unwrap().unwrap()["state"], "paused");
        registry.ssh_policy(A, false).unwrap();
        setup.resume_route(&entry.id).unwrap();
        setup
            .recover_saved(&registry, A, &binding(&registry))
            .await
            .unwrap();
        assert!(registry.route_available(A));
        setup.close();
        fs::remove_dir_all(dir).unwrap();
    });
}
#[test]
fn changed_pin_identity_or_enrollment_never_publishes_a_route() {
    tauri::async_runtime::block_on(async {
        for failure in ["pin", "installation", "enrollment"] {
            let dir = root();
            let mut setup = Setup::new(dir.clone()).unwrap();
            let entry = inspected(&setup, A);
            tunnel_fixture(&mut setup, if failure == "installation" { B } else { A });
            let registry = registry(&dir, true);
            setup.restore_bindings(&registry).unwrap();
            if failure == "pin" {
                fs::write(
                    setup.directory.join(format!("{}.known_hosts", entry.id)),
                    "changed",
                )
                .unwrap();
            }
            if failure == "enrollment" {
                fs::write(setup.directory.join("fixture-reject"), "reject").unwrap();
            }
            assert!(
                setup
                    .recover_saved(&registry, A, &binding(&registry))
                    .await
                    .is_err(),
                "{failure}"
            );
            assert_eq!(binding(&registry).route, OLD);
            assert!(!registry.route_available(A));
            assert!(setup.inner.lock().unwrap().tunnels.is_empty());
            setup.close();
            fs::remove_dir_all(dir).unwrap();
        }
    });
}
#[test]
fn cancellation_generation_prevents_late_route_publication_even_after_resume() {
    tauri::async_runtime::block_on(async {
        let dir = root();
        let mut setup = Setup::new(dir.clone()).unwrap();
        let entry = inspected(&setup, A);
        tunnel_fixture(&mut setup, A);
        let registry = registry(&dir, true);
        setup.restore_bindings(&registry).unwrap();
        let old = binding(&registry);
        let route = setup.tunnel(&entry.id).await.unwrap().endpoint.unwrap();
        registry.ssh_policy(A, true).unwrap();
        registry.ssh_policy(A, false).unwrap();
        assert!(registry
            .replace_ssh(A, &old, &route, || true)
            .await
            .unwrap_err()
            .contains("changed or paused"));
        assert_eq!(binding(&registry).route, OLD);
        assert!(!registry.route_available(A));
        assert!(
            registry
                .replace_ssh(A, &binding(&registry), &route, || false)
                .await
                .is_err(),
            "Shutdown/cancelled tunnel cannot publish"
        );
        setup.close();
        fs::remove_dir_all(dir).unwrap();
    });
}
#[test]
fn ambiguous_missing_removed_and_direct_connections_are_not_guessed() {
    let dir = root();
    let setup = Setup::new(dir.clone()).unwrap();
    let registry = registry(&dir, true);
    inspected(&setup, A);
    inspected(&setup, A);
    inspected(&setup, B);
    setup.restore_bindings(&registry).unwrap();
    assert!(
        registry.ssh_bindings().unwrap().is_empty(),
        "Ambiguous A journals and B's direct HTTPS route are untouched"
    );
    assert_eq!(
        metadata(&dir)["environments"][B]["activeRoute"],
        "https://other.example"
    );
    registry
        .attach_ssh(
            &Uuid::new_v4().to_string(),
            &Uuid::new_v4().to_string(),
            false,
        )
        .unwrap();
    assert_eq!(
        metadata(&dir)["environments"].as_object().unwrap().len(),
        2,
        "No removed connection is recreated"
    );
    setup.close();
    fs::remove_dir_all(dir).unwrap();
}
#[test]
fn concurrent_recovery_attempts_own_only_one_tunnel() {
    tauri::async_runtime::block_on(async {
        let dir = root();
        let mut setup = Setup::new(dir.clone()).unwrap();
        inspected(&setup, A);
        tunnel_fixture(&mut setup, A);
        let registry = registry(&dir, true);
        setup.restore_bindings(&registry).unwrap();
        let expected = binding(&registry);
        let (first, second) = tokio::join!(
            setup.recover_saved(&registry, A, &expected),
            setup.recover_saved(&registry, A, &expected)
        );
        assert!(first.is_ok() || second.is_ok());
        assert_eq!(setup.inner.lock().unwrap().tunnels.len(), 1);
        assert!(registry.route_available(A));
        assert_eq!(
            metadata(&dir)["environments"][A]["routes"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        setup.close();
        fs::remove_dir_all(dir).unwrap();
    });
}
#[test]
fn reconnect_backoff_is_bounded_and_auth_failures_need_attention() {
    assert!(retryable("Cannot reach your server. network unavailable"));
    assert!(!retryable("Device enrollment revoked"));
    assert!(!retryable("Pinned host key changed; connection blocked"));
    assert!(!retryable(
        "SSH installation identity does not match this saved server"
    ));
    assert!(retry_delay(1, A) < retry_delay(4, A));
    assert!(retry_delay(u32::MAX, A) < Duration::from_secs(61));
    assert_ne!(retry_delay(1, A), retry_delay(1, B));
}

fn spawn_signing_mode_server(
    environment: &str,
    mode: Arc<std::sync::atomic::AtomicU8>,
) -> (String, std::thread::JoinHandle<()>) {
    use ed25519_dalek::{Signature, SigningKey};
    use std::io::{Read, Write};
    use std::net::TcpListener;

    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let env = environment.to_string();
    let descriptor = environments::tests::descriptor(environment);
    let verifying = SigningKey::from_bytes(&[7; 32]).verifying_key();

    let handle = std::thread::spawn(move || {
        // Handle up to 32 requests in this test server.
        for _ in 0..32 {
            let Ok((mut stream, _)) = listener.accept() else {
                break;
            };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            let header_end = loop {
                let n = stream.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break None;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break Some(pos);
                }
            };
            let Some(header_end) = header_end else {
                continue;
            };
            let head = String::from_utf8_lossy(&buf[..header_end]).to_string();
            let content_len: usize = head
                .lines()
                .find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case("content-length")
                        .then(|| v.trim().parse::<usize>().ok())
                        .flatten()
                })
                .unwrap_or(0);
            while buf.len() < header_end + 4 + content_len {
                let n = stream.read(&mut chunk).unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            let body = &buf[header_end + 4..header_end + 4 + content_len];
            let first_line = head.lines().next().unwrap_or("");
            let mut parts = first_line.split_whitespace();
            let method = parts.next().unwrap_or("");
            let path = parts.next().unwrap_or("");
            let header = |name: &str| -> Option<String> {
                head.lines().find_map(|line| {
                    let (k, v) = line.split_once(':')?;
                    k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
                })
            };

            let current_mode = mode.load(Ordering::SeqCst);
            // mode 0 = legacy raw-body signing only; mode 1 = strict outpost-http-v2; mode 2 = reject all signatures
            let (status, resp_value) = if method == "POST" && path == "/v2/update/apply" {
                let device_id = header("x-outpost-device-id").unwrap_or_default();
                let env_id = header("x-outpost-environment-id").unwrap_or_default();
                let issued_at = header("x-outpost-issued-at").unwrap_or_default();
                let sha256 = header("x-outpost-sha256").unwrap_or_default();
                let manifest_b64 = header("x-outpost-manifest").unwrap_or_default();
                let sig_b64 = header("x-outpost-signature").unwrap_or_default();
                let manifest_hash: String = Sha256::digest(manifest_b64.as_bytes())
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                let payload = format!(
                    "update.apply\n{env_id}\n{device_id}\n{issued_at}\n{sha256}\n{manifest_hash}\n"
                );
                let ok = current_mode != 2
                    && STANDARD
                        .decode(&sig_b64)
                        .ok()
                        .and_then(|s| Signature::from_slice(&s).ok())
                        .is_some_and(|sig| verifying.verify_strict(payload.as_bytes(), &sig).is_ok());
                if ok {
                    (202, json!({ "ok": true, "started": true, "releaseId": "host-22222222222222222222" }))
                } else {
                    (409, json!({ "error": "invalid_signature", "message": "invalid_signature" }))
                }
            } else if method == "POST" && path == "/v2/query" {
                let sig_b64 = header("x-outpost-signature").unwrap_or_default();
                let sig_ok = STANDARD
                    .decode(&sig_b64)
                    .ok()
                    .and_then(|s| Signature::from_slice(&s).ok())
                    .is_some_and(|sig| match current_mode {
                        0 => verifying.verify_strict(body, &sig).is_ok(),
                        1 => {
                            let expected = crate::transport::http_request_signing_payload("POST", "/v2/query", body);
                            verifying.verify_strict(&expected, &sig).is_ok()
                        }
                        _ => false,
                    });
                if !sig_ok {
                    (409, json!({ "error": "invalid_signature", "message": "invalid_signature" }))
                } else {
                    let parsed: Value = serde_json::from_slice(body).unwrap_or_default();
                    match parsed["type"].as_str() {
                        Some("environment") => (200, descriptor.clone()),
                        Some("update.status") => (
                            200,
                            json!({
                                "schema": 2,
                                "updaterReady": true,
                                "currentRelease": "host-11111111111111111111",
                                "previousRelease": Value::Null,
                                "state": "idle",
                                "stage": "Ready",
                                "operationId": Value::Null,
                                "targetRelease": Value::Null,
                                "startedAt": Value::Null,
                                "updatedAt": Value::Null,
                                "finishedAt": Value::Null,
                                "error": Value::Null,
                                "logTail": Value::Null,
                                "releases": ["host-11111111111111111111"]
                            }),
                        ),
                        _ => (400, json!({ "error": "unknown_query", "message": "unknown_query" })),
                    }
                }
            } else {
                (404, json!({ "error": "not_found", "message": "not_found" }))
            };

            let resp_bytes = serde_json::to_vec(&resp_value).unwrap();
            let raw = format!(
                "HTTP/1.1 {status} OK\r\ncontent-type: application/json\r\nx-outpost-environment-id: {env}\r\nx-outpost-protocol-version: 2\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                resp_bytes.len()
            );
            let _ = stream.write_all(raw.as_bytes());
            let _ = stream.write_all(&resp_bytes);
        }
    });

    (format!("http://127.0.0.1:{}", addr.port()), handle)
}

#[test]
fn legacy_signing_server_is_restricted_to_updates_and_upgrades_to_v2() {
    tauri::async_runtime::block_on(async {
        let dir = root();
        let setup = Setup::new(dir.clone()).unwrap();
        inspected(&setup, A);
        let registry = registry(&dir, true);
        setup.restore_bindings(&registry).unwrap();

        let mode = Arc::new(std::sync::atomic::AtomicU8::new(0)); // legacy raw-body signing only
        let (endpoint, _server) = spawn_signing_mode_server(A, mode.clone());
        let expected = binding(&registry);

        registry
            .replace_ssh(A, &expected, &endpoint, || true)
            .await
            .unwrap();

        let state = registry.get(A).unwrap();
        assert!(registry.route_available(A));
        assert!(state.is_legacy_update_only());
        assert_eq!(
            registry.lifecycle(A).unwrap().unwrap()["state"],
            "update_required"
        );

        // Normal traffic MUST remain blocked while server only accepts legacy signing.
        for (path, body) in [
            ("v1/query", json!({"type": "snapshot", "payload": {}})),
            ("v1/commands", json!({"type": "task.create", "payload": {}})),
            ("v1/agent", json!({"type": "agent", "payload": {}})),
            ("v1/browser", json!({"type": "browser", "payload": {}})),
            ("v1/pair-device", json!({"type": "pair", "payload": {}})),
            ("v1/stream", json!({"type": "subscribe", "payload": {}})),
            ("v1/update/rollback", json!({"type": "update.rollback", "payload": {}})),
        ] {
            let err = state.prepare_request(path, body, true).unwrap_err();
            assert!(
                err.contains("Server update required"),
                "{path} should be blocked in legacy_update_only mode, got: {err}"
            );
        }
        assert!(state
            .browser_stream_url(&"a".repeat(64))
            .unwrap_err()
            .contains("Server update required"));

        // legacy_update_query rejects any non-update kind before signing.
        assert!(state.legacy_update_query("snapshot").await.is_err());
        assert!(state.legacy_update_query("agent").await.is_err());

        // Update status check and update push succeed in legacy_update_only mode.
        let status = state.legacy_update_query("update.status").await.unwrap();
        assert_eq!(status["updaterReady"], true);
        let tarball = b"synthetic-release-tarball".to_vec();
        let sha: String = Sha256::digest(&tarball)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let applied = state
            .push_update(br#"{"id":"host-22222222222222222222"}"#, tarball, &sha)
            .await
            .unwrap();
        assert_eq!(applied["started"], true);

        // Health check while still on legacy signing stays update_required.
        assert!(!registry.check_ssh(A).await.unwrap());
        assert!(state.is_legacy_update_only());

        // Once the server upgrades to strict outpost-http-v2, check_ssh automatically restores full access.
        mode.store(1, Ordering::SeqCst);
        assert!(registry.check_ssh(A).await.unwrap());
        assert!(!state.is_legacy_update_only());
        assert!(state
            .prepare_request("v1/query", json!({"type": "snapshot", "payload": {}}), true)
            .is_ok());

        setup.close();
        fs::remove_dir_all(dir).unwrap();
    });
}

#[test]
fn rejected_key_on_both_v2_and_legacy_still_fails_closed() {
    tauri::async_runtime::block_on(async {
        let dir = root();
        let setup = Setup::new(dir.clone()).unwrap();
        inspected(&setup, A);
        let registry = registry(&dir, true);
        setup.restore_bindings(&registry).unwrap();

        let mode = Arc::new(std::sync::atomic::AtomicU8::new(2)); // reject all signatures
        let (endpoint, _server) = spawn_signing_mode_server(A, mode);
        let expected = binding(&registry);

        let err = registry
            .replace_ssh(A, &expected, &endpoint, || true)
            .await
            .unwrap_err();
        assert_eq!(err, "invalid_signature");
        assert!(!registry.route_available(A));
        assert!(!registry.get(A).unwrap().is_legacy_update_only());

        setup.close();
        fs::remove_dir_all(dir).unwrap();
    });
}

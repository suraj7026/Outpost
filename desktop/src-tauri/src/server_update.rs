//! Thin Mac-to-server push client for the v2 server-owned updater (`outpost-ctl`),
//! plus a one-shot in-app SSH migration path for existing pre-v2 servers.
//!
//! Once migrated, updates push directly over the authenticated Mac↔Server connection with no
//! SSH pipes, no sudo prompts, and no local Mac journal.
use super::install::{python, resource};
use super::*;
use ed25519_dalek::{Signature, VerifyingKey};
use std::{io::Read, os::unix::fs::OpenOptionsExt, path::Path};

const MAX_ARCHIVE_BYTES: u64 = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES: u64 = 64 * 1024;
const MIGRATE_SCRIPT: &str = include_str!("../../../deploy/environment/migrate_v2_updater.py");
const OUTPOST_CTL: &str = include_str!("../../../deploy/environment/outpost-ctl.mjs");
const PROBE_SUDO_CMD: &str =
    "if [ \"$(id -u)\" = 0 ]; then printf 'root\\n'; elif /usr/bin/sudo -n true 2>/dev/null; then printf 'nopass\\n'; else printf 'pass\\n'; fi";

fn is_sha256(value: &Value) -> bool {
    value.as_str().is_some_and(|hash| {
        hash.len() == 64
            && hash
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

fn validate_bundled_metadata(metadata: &Value) -> Result<(), String> {
    let id = metadata["id"].as_str().unwrap_or("");
    let valid_id = id.strip_prefix("host-").is_some_and(|hex| {
        hex.len() == 20
            && hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    });
    if metadata["schema"].as_u64() != Some(1)
        || !valid_id
        || !is_sha256(&metadata["sha256"])
        || !metadata["size"]
            .as_u64()
            .is_some_and(|s| s > 0 && s <= MAX_ARCHIVE_BYTES)
        || metadata["manifest"]["id"].as_str() != Some(id)
    {
        return Err("Bundled server release metadata is invalid".into());
    }
    Ok(())
}

pub(super) fn trusted_publisher_keys() -> Vec<String> {
    option_env!("OUTPOST_TRUSTED_PUBLISHER_KEYS")
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|key| !key.is_empty())
        .map(str::to_owned)
        .collect()
}

pub(super) fn publisher_fingerprint(encoded: &str) -> Option<String> {
    let bytes: [u8; 32] = STANDARD.decode(encoded).ok()?.try_into().ok()?;
    VerifyingKey::from_bytes(&bytes).ok()?;
    Some(format!("SHA256:{:x}", Sha256::digest(bytes)))
}

pub(super) fn verify_signed_metadata<'a>(
    metadata: &'a Value,
    trusted: &[String],
) -> Result<&'a str, String> {
    validate_bundled_metadata(metadata)?;
    let authorization = &metadata["authorization"];
    let publisher = authorization["publisherPublicKey"]
        .as_str()
        .filter(|key| trusted.iter().any(|trusted_key| trusted_key == key))
        .ok_or("Bundled release publisher key is missing or untrusted")?;
    let invalid = || "Bundled release signature is invalid".to_string();
    let key: [u8; 32] = STANDARD
        .decode(publisher)
        .map_err(|_| invalid())?
        .try_into()
        .map_err(|_| invalid())?;
    let key = VerifyingKey::from_bytes(&key).map_err(|_| invalid())?;
    let signature = STANDARD
        .decode(authorization["signature"].as_str().ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    let signature = Signature::from_slice(&signature).map_err(|_| invalid())?;
    let payload = STANDARD
        .decode(authorization["payload"].as_str().ok_or_else(invalid)?)
        .map_err(|_| invalid())?;
    key.verify_strict(&payload, &signature)
        .map_err(|_| invalid())?;
    let signed: Value = serde_json::from_slice(&payload).map_err(|_| invalid())?;
    if signed["schema"].as_u64() != Some(1)
        || ["manifest", "sha256", "size", "runtimePinsSha256", "requiredTools"]
            .iter()
            .any(|field| signed[*field] != metadata[*field])
    {
        return Err("Bundled release metadata does not match its signature".into());
    }
    Ok(publisher)
}

fn read_release_file(path: &Path, limit: u64) -> std::io::Result<Vec<u8>> {
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)?;
    let info = file.metadata()?;
    if !info.is_file() || info.len() > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Invalid release file",
        ));
    }
    let mut bytes = Vec::with_capacity(info.len() as usize);
    file.take(limit + 1).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > limit {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "Release file exceeds size limit",
        ));
    }
    Ok(bytes)
}

pub(super) fn read_metadata_file(path: &Path) -> Result<(Value, Vec<u8>), String> {
    let bytes = read_release_file(path, MAX_MANIFEST_BYTES)
        .map_err(|_| "Bundled server release metadata unreadable")?;
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|_| "Invalid bundled release metadata JSON")?;
    validate_bundled_metadata(&value)?;
    Ok((value, bytes))
}

fn read_bundled_metadata(app: &tauri::AppHandle) -> Result<(Value, Vec<u8>), String> {
    read_metadata_file(&resource(app, "host-release.json")?)
}

pub(super) fn read_verified_tarball(
    path: &Path,
    expected_sha: &str,
    expected_size: u64,
) -> Result<Vec<u8>, String> {
    if expected_size == 0 || expected_size > MAX_ARCHIVE_BYTES {
        return Err("Invalid bundled release size".into());
    }
    let bytes = read_release_file(path, expected_size)
        .map_err(|_| "Bundled server archive unreadable or exceeds its reviewed size")?;
    if bytes.len() as u64 != expected_size {
        return Err("Bundled server archive size mismatch".to_string());
    }
    let sha = format!("{:x}", Sha256::digest(&bytes));
    if sha != expected_sha {
        return Err("Bundled server archive checksum mismatch".to_string());
    }
    Ok(bytes)
}

fn read_bundled_tarball(app: &tauri::AppHandle, metadata: &Value) -> Result<(Vec<u8>, String), String> {
    let sha = metadata["sha256"].as_str().ok_or("Missing bundled sha256")?;
    let size = metadata["size"].as_u64().ok_or("Missing bundled size")?;
    let bytes = read_verified_tarball(&resource(app, "host-release.tar.gz")?, sha, size)?;
    Ok((bytes, sha.into()))
}

fn bundled_summary(metadata: &Value) -> Value {
    json!({
        "id": metadata["id"],
        "commit": metadata["commit"],
        "builtAt": metadata["builtAt"],
        "size": metadata["size"],
        "sha256": metadata["sha256"],
        "sequence": metadata["manifest"]["sequence"],
        "piVersion": metadata["manifest"]["piVersion"],
        "extensions": metadata["manifest"]["extensions"],
        "signed": verify_signed_metadata(metadata, &trusted_publisher_keys()).is_ok(),
    })
}

fn compute_update_available(bundled_id: &str, current_release: Option<&str>) -> bool {
    match current_release {
        Some(current) if !current.is_empty() => current != bundled_id,
        _ => true,
    }
}

fn migration_info(
    setup: &Setup,
    registry: &environments::Registry,
    environment_id: &str,
) -> Value {
    match terminal::resolve(setup, registry, Some(environment_id)) {
        Ok(bound) => {
            let needs_password = setup
                .entry(&bound.target.setup_id)
                .ok()
                .and_then(|e| e.inspection)
                .map_or(true, |i| i.uid != 0 && i.sudo != "policy_readable");
            json!({
                "available": true,
                "target": format!("{}@{}:{}", bound.target.user, bound.target.host, bound.target.port),
                "needsPassword": needs_password,
            })
        }
        Err(_) => json!({
            "available": false,
            "target": Value::Null,
            "needsPassword": false,
        }),
    }
}

fn run_ssh_capture(
    program: &str,
    args: &[String],
    input: Vec<u8>,
    timeout: Duration,
    limit: usize,
) -> Result<(bool, Vec<u8>), String> {
    let mut child = OwnedChild(
        Command::new(program)
            .args(args)
            .env_remove("SSH_ASKPASS")
            .env("SSH_ASKPASS_REQUIRE", "never")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| "Cannot launch system SSH")?,
    );
    let mut stdin = child.stdin.take().ok_or("Missing SSH stdin pipe")?;
    let mut stdout = child.stdout.take().ok_or("Missing SSH stdout pipe")?;
    let mut payload = zeroize::Zeroizing::new(input);
    let writer = thread::spawn(move || {
        let _ = stdin.write_all(&payload);
        payload.fill(0);
    });
    let overflow = Arc::new(AtomicBool::new(false));
    let reader_overflow = overflow.clone();
    let reader = thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .by_ref()
            .take((limit + 1) as u64)
            .read_to_end(&mut bytes);
        reader_overflow.store(bytes.len() > limit, Ordering::SeqCst);
        (result, bytes)
    });
    let start = Instant::now();
    let status = loop {
        if start.elapsed() >= timeout || overflow.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            break None;
        }
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => thread::sleep(Duration::from_millis(25)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let _ = writer.join();
    let (read_res, bytes) = reader.join().map_err(|_| "SSH output interrupted")?;
    let Some(exit) = status else {
        return Err("Server migration timed out or exceeded output limit.".into());
    };
    if read_res.is_err() || bytes.len() > limit {
        return Err("Server migration response exceeded size limit.".into());
    }
    Ok((exit.success(), bytes))
}

fn prompt_migration_password(target: &terminal::Target) -> Result<zeroize::Zeroizing<Vec<u8>>, String> {
    let prompt = format!(
        "Enter the sudo password for {}@{}:{}. This migrates your server once to the v2 updater and installs this app's release. All tasks, chats, credentials, and Chrome profiles are preserved. The password is not saved.",
        target.user, target.host, target.port
    );
    let quoted = serde_json::to_string(&prompt).map_err(|_| "Invalid migration target")?;
    let script = format!(
        "text returned of (display dialog {quoted} default answer \"\" with hidden answer buttons {{\"Cancel\", \"Migrate server\"}} default button \"Migrate server\" with title \"Outpost server migration\")"
    );
    let mut secret = zeroize::Zeroizing::new(
        run(
            "/usr/bin/osascript",
            &["-e".into(), script],
            b"",
            Duration::from_secs(180),
            &AtomicBool::new(false),
        )
        .map_err(|_| "Server migration cancelled.".to_string())?,
    );
    while secret.last() == Some(&b'\n') || secret.last() == Some(&b'\r') {
        secret.pop();
    }
    if secret.is_empty() || secret.len() > 1024 || secret.contains(&b'\n') {
        return Err("Invalid or empty sudo password.".into());
    }
    Ok(secret)
}

fn pre_v2_migration_status(env: &Value) -> Value {
    json!({
        "schema": 2,
        "updaterReady": false,
        "currentRelease": env["runtime"]["release"],
        "previousRelease": Value::Null,
        "state": "idle",
        "stage": "Server needs one-time v2 updater migration",
        "operationId": Value::Null,
        "targetRelease": Value::Null,
        "startedAt": Value::Null,
        "updatedAt": Value::Null,
        "finishedAt": Value::Null,
        "error": Value::Null,
        "logTail": Value::Null,
        "releases": [],
    })
}

async fn fetch_legacy_server_status(
    registry: &environments::Registry,
    environment_id: &str,
    state: &crate::transport::State,
    original_error: String,
) -> Result<(Value, bool), String> {
    let env = state
        .legacy_update_query("environment")
        .await
        .map_err(|_| original_error)?;
    environments::validate_descriptor(&env, Some(environment_id))?;
    registry.mark_legacy_update_only(environment_id)?;
    match state.legacy_update_query("update.status").await {
        Ok(status) => Ok((status, true)),
        Err(err) if err.contains("unknown_query") || err.contains("Unsupported query") => {
            Ok((pre_v2_migration_status(&env), true))
        }
        Err(err) => Err(err),
    }
}

async fn fetch_server_status(
    registry: &environments::Registry,
    environment_id: &str,
    state: &crate::transport::State,
) -> Result<(Value, bool), String> {
    if state.is_legacy_update_only() {
        match state.v2_environment_probe().await {
            Ok(env) if environments::validate_descriptor(&env, Some(environment_id)).is_ok() => {
                registry.mark_v2_ready(environment_id)?;
            }
            Ok(_) => {
                return Err("Discovered installation does not match expected environment".into());
            }
            Err(err) if err == "invalid_signature" => {
                return fetch_legacy_server_status(registry, environment_id, state, err).await;
            }
            Err(err) => return Err(err),
        }
    }
    match environments::query_value(state, "update.status".into(), json!({})).await {
        Ok(status) => Ok((status, false)),
        Err(err) if err == "invalid_signature" => {
            fetch_legacy_server_status(registry, environment_id, state, err).await
        }
        Err(err) => {
            // Older pre-v2 servers return unknown_query for update.status; fall back cleanly
            // to /v2/environment so the UI can offer one-click migration.
            if err.contains("unknown_query") || err.contains("Unsupported query") {
                let env = environments::query_value(state, "environment".into(), json!({})).await?;
                Ok((pre_v2_migration_status(&env), false))
            } else {
                Err(err)
            }
        }
    }
}

#[tauri::command]
pub async fn server_update_status(
    app: tauri::AppHandle,
    setup: tauri::State<'_, Arc<Setup>>,
    registry: tauri::State<'_, environments::Registry>,
    environment_id: String,
) -> Result<Value, String> {
    environments::validate_id(&environment_id)?;
    let (bundled_meta, _) = read_bundled_metadata(&app)?;
    let bundled = bundled_summary(&bundled_meta);
    let state = registry.get(&environment_id)?;
    let (server, legacy_signing) = fetch_server_status(&registry, &environment_id, &state).await?;
    let current_release = server["currentRelease"].as_str();
    let bundled_id = bundled_meta["id"].as_str().unwrap_or("");
    let update_available = compute_update_available(bundled_id, current_release);
    let migration = migration_info(&setup, &registry, &environment_id);
    Ok(json!({
        "environmentId": environment_id,
        "bundled": bundled,
        "server": server,
        "updateAvailable": update_available,
        "migration": migration,
        "legacySigning": legacy_signing,
    }))
}

#[tauri::command]
pub async fn server_update_check(
    app: tauri::AppHandle,
    setup: tauri::State<'_, Arc<Setup>>,
    registry: tauri::State<'_, environments::Registry>,
    environment_id: String,
) -> Result<Value, String> {
    server_update_status(app, setup, registry, environment_id).await
}

#[tauri::command]
pub async fn server_update_apply(
    app: tauri::AppHandle,
    setup: tauri::State<'_, Arc<Setup>>,
    registry: tauri::State<'_, environments::Registry>,
    environment_id: String,
) -> Result<Value, String> {
    environments::validate_id(&environment_id)?;
    let (bundled_meta, manifest_bytes) = read_bundled_metadata(&app)?;
    verify_signed_metadata(&bundled_meta, &trusted_publisher_keys())?;
    let app_clone = app.clone();
    let meta_clone = bundled_meta.clone();

    let (tarball_bytes, actual_sha) =
        tauri::async_runtime::spawn_blocking(move || read_bundled_tarball(&app_clone, &meta_clone))
            .await
            .map_err(|_| "Release archive read interrupted")??;

    let state = registry.get(&environment_id)?;
    let reply = state
        .push_update(&manifest_bytes, tarball_bytes, &actual_sha)
        .await?;
    setup.wake();
    Ok(json!({
        "ok": true,
        "started": reply["started"],
        "releaseId": reply["releaseId"],
        "bundled": bundled_summary(&bundled_meta),
    }))
}

#[tauri::command]
pub async fn server_update_migrate(
    app: tauri::AppHandle,
    setup: tauri::State<'_, Arc<Setup>>,
    registry: tauri::State<'_, environments::Registry>,
    environment_id: String,
) -> Result<Value, String> {
    environments::validate_id(&environment_id)?;
    let bound = terminal::resolve(&setup, &registry, Some(&environment_id))?;
    let (bundled_meta, _) = read_bundled_metadata(&app)?;
    let publisher_key = verify_signed_metadata(&bundled_meta, &trusted_publisher_keys())?.to_owned();

    let setup_arc = setup.inner().clone();
    let app_clone = app.clone();
    let meta_clone = bundled_meta.clone();
    let prompt_target = bound.target.clone();
    let probe_args = {
        let mut args = terminal::ssh_args(&setup_arc, &bound, false)?;
        args.push(PROBE_SUDO_CMD.into());
        args
    };
    let migrate_base_args = terminal::ssh_args(&setup_arc, &bound, false)?;

    // Run SSH probe + optional macOS sudo prompt + tarball upload + migration on a blocking thread.
    let (mode, secret, tarball_bytes, actual_sha) = tauri::async_runtime::spawn_blocking(move || {
        let (tarball_bytes, actual_sha) = read_bundled_tarball(&app_clone, &meta_clone)?;
        let (ok, out) = run_ssh_capture(
            setup_arc.ssh_program(),
            &probe_args,
            Vec::new(),
            Duration::from_secs(20),
            1024,
        )?;
        if !ok {
            return Err(
                "Could not connect over SSH to migrate this server. Check your SSH key/agent and server reachability."
                    .into(),
            );
        }
        let mode = String::from_utf8_lossy(&out).trim().to_string();
        let mode = match mode.as_str() {
            "root" => "root",
            "nopass" => "nopass",
            _ => "pass",
        };
        let secret = if mode == "pass" {
            Some(prompt_migration_password(&prompt_target)?)
        } else {
            None
        };
        Ok::<_, String>((mode, secret, tarball_bytes, actual_sha))
    })
    .await
    .map_err(|_| "Server migration interrupted")??;

    // Revalidate that saved SSH trust/ownership did not change while prompting for password.
    terminal::revalidate(&setup, &registry, &bound)?;

    let setup_arc = setup.inner().clone();
    let meta_for_packet = bundled_meta.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let header = json!({
            "ctlSource": OUTPOST_CTL,
            "publisherKey": publisher_key,
            "manifest": meta_for_packet,
            "tarballSize": tarball_bytes.len(),
            "tarballSha256": actual_sha,
        });
        let header_bytes =
            serde_json::to_vec(&header).map_err(|_| "Failed to encode migration header")?;

        let mut input = Vec::with_capacity(
            secret.as_ref().map_or(0, |s| s.len() + 1)
                + header_bytes.len()
                + 1
                + tarball_bytes.len(),
        );
        if let Some(mut pw) = secret {
            input.extend_from_slice(&pw);
            input.push(b'\n');
            pw.fill(0);
        }
        input.extend_from_slice(&header_bytes);
        input.push(b'\n');
        input.extend_from_slice(&tarball_bytes);

        let prefix = match mode {
            "root" => "",
            "nopass" => "/usr/bin/sudo -n -- ",
            _ => "/usr/bin/sudo -k -S -p '' -- ",
        };
        let mut args = migrate_base_args;
        args.push(format!("{prefix}{} --from-stdin", python(MIGRATE_SCRIPT)));

        let (ok, stdout) = run_ssh_capture(
            setup_arc.ssh_program(),
            &args,
            input,
            Duration::from_secs(300),
            256 * 1024,
        )?;

        if let Ok(parsed) = serde_json::from_slice::<Value>(&stdout) {
            if parsed["migrated"].as_bool() == Some(true) && parsed["error"].is_null() {
                return Ok(parsed);
            }
            // If migration installed outpost-ctl and initial apply returned a structured status
            // (including journalctl logTail), return it cleanly so the UI can display server logs.
            if parsed["status"].is_object() {
                return Ok(parsed);
            }
            let message = parsed["error"]
                .as_str()
                .unwrap_or("Server migration failed on remote host")
                .to_string();
            return Err(message);
        }
        if !ok {
            if mode == "pass" {
                return Err(
                    "Sudo authentication failed or migration exited early. Check your password and try again."
                        .into(),
                );
            }
            return Err("Server migration failed over SSH. Check server permissions and try again.".into());
        }
        Err("Server migration returned an unreadable response.".into())
    })
    .await
    .map_err(|_| "Server migration interrupted")??;

    setup.wake();
    Ok(json!({
        "ok": result["migrated"].as_bool() == Some(true) && result["error"].is_null(),
        "migrated": result["migrated"],
        "applied": result["applied"],
        "error": result["error"],
        "currentRelease": result["currentRelease"],
        "status": result["status"],
        "bundled": bundled_summary(&bundled_meta),
    }))
}

#[tauri::command]
pub async fn server_update_rollback(
    registry: tauri::State<'_, environments::Registry>,
    environment_id: String,
) -> Result<Value, String> {
    environments::validate_id(&environment_id)?;
    let state = registry.get(&environment_id)?;
    state.rollback_update().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_bundled_release_metadata_and_update_availability() {
        let valid = json!({
            "schema": 1,
            "id": "host-11111111111111111111",
            "sha256": "a".repeat(64),
            "size": 1024,
            "manifest": { "id": "host-11111111111111111111", "sequence": 10, "piVersion": "1.5.2", "extensions": [] }
        });
        assert!(validate_bundled_metadata(&valid).is_ok());

        let mut bad_id = valid.clone();
        bad_id["id"] = json!("not-a-host-id");
        assert!(validate_bundled_metadata(&bad_id).is_err());

        let mut oversized = valid.clone();
        oversized["size"] = json!(MAX_ARCHIVE_BYTES + 1);
        assert!(validate_bundled_metadata(&oversized).is_err());

        assert!(compute_update_available("host-22222222222222222222", Some("host-11111111111111111111")));
        assert!(!compute_update_available("host-22222222222222222222", Some("host-22222222222222222222")));
        assert!(compute_update_available("host-22222222222222222222", None));
        assert!(!MIGRATE_SCRIPT.is_empty());
        assert!(!OUTPOST_CTL.is_empty());
    }
}

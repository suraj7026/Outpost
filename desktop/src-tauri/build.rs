fn main() {
    println!("cargo:rerun-if-env-changed=OUTPOST_TRUSTED_PUBLISHER_KEYS");
    let profile = std::env::var("PROFILE").unwrap_or_default();
    let trusted_keys = std::env::var("OUTPOST_TRUSTED_PUBLISHER_KEYS").unwrap_or_default();
    let has_trusted_key = trusted_keys.split(',').any(|k| !k.trim().is_empty());
    if profile == "release" && !has_trusted_key {
        panic!(
            "Release builds require OUTPOST_TRUSTED_PUBLISHER_KEYS to contain at least one base64 Ed25519 publisher public key"
        );
    }
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("native/window_controls.m")
            .flag("-fobjc-arc")
            .compile("outpost_window_controls");
        println!("cargo:rustc-link-lib=framework=Cocoa");
        println!("cargo:rustc-link-lib=framework=CoreGraphics");
        println!("cargo:rerun-if-changed=native/window_controls.m");
    }
    tauri_build::build()
}

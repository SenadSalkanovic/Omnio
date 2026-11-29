fn main() {
    println!("cargo:rerun-if-env-changed=APP_NAME");
    let name = std::env::var("APP_NAME").unwrap_or_else(|_| "OblakNest".to_string());
    println!("cargo:rustc-env=APP_NAME={name}");
    tauri_build::build()
}

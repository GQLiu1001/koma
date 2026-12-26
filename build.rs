use std::path::Path;

fn main() {
    // Ensure web/dist exists on a fresh clone so rust-embed compiles cleanly even before `npm run build`
    let dist = Path::new("web/dist");
    if !dist.exists() {
        let _ = std::fs::create_dir_all(dist);
    }
    println!("cargo:rerun-if-changed=web/dist");
}

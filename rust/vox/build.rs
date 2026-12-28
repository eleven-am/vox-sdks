//! Generates the gRPC client and server code from `vox.proto`: the repository's own copy when
//! built inside it, the copy shipped in the package otherwise.

use std::path::PathBuf;

const PROTO_FILE: &str = "vox.proto";

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let repository_root = manifest.join("../../proto");
    let proto_root = if repository_root.join(PROTO_FILE).is_file() {
        repository_root
    } else {
        manifest.join("proto")
    };
    println!(
        "cargo:rerun-if-changed={}",
        proto_root.join(PROTO_FILE).display()
    );
    println!("cargo:rerun-if-changed=build.rs");
    let descriptors = protox::compile([PROTO_FILE], [&proto_root])?;
    tonic_prost_build::configure().compile_fds(descriptors)?;
    Ok(())
}

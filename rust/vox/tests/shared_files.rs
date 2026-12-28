//! Keeps the crate's copies of the shared contract files identical to the repository's originals.
//!
//! This test is excluded from the published package, which carries only the copies.

use std::fs;
use std::path::Path;

fn assert_identical(copy: &str, original: &str) {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"));
    let copy_bytes = fs::read(root.join(copy)).expect("the copy must exist");
    let original_bytes = fs::read(root.join(original)).expect("the original must exist");
    assert!(
        copy_bytes == original_bytes,
        "{copy} differs from {original}: copy it over with `cp {original} {copy}`"
    );
}

#[test]
fn the_proto_copy_matches_the_shared_contract() {
    assert_identical("proto/vox.proto", "../../proto/vox.proto");
}

#[test]
fn the_speech_context_fixture_copy_matches_the_shared_fixture() {
    assert_identical(
        "fixtures/speech-context-v2.json",
        "../../fixtures/speech-context-v2.json",
    );
}

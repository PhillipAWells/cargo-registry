fn main() {
    println!("cargo::rerun-if-changed=build.rs");
    println!("cargo::rustc-env=FX_BUILD={}", fx_helper::answer());
}

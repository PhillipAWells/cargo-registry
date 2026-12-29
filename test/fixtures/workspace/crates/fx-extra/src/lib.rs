pub fn total() -> u32 {
    #[cfg(feature = "help")]
    let help = fx_helper::answer();
    #[cfg(not(feature = "help"))]
    let help = 0;
    base::answer() + help + env!("FX_BUILD").parse::<u32>().unwrap()
}

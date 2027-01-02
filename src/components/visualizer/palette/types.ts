// What a listener may change about the colour sheet: what is printed on it, and where its colours come from.

export interface PaletteTuning {
    /** The theme's four colours with their names and hex codes, beside the song's title. */
    swatches: boolean;
    /** The whole song's lyric down the side. */
    songSheet: boolean;
    /** The tinted block behind each sung word. */
    blocks: boolean;
    /** Words take the theme's keyword and whole-song colours; off, they take turns in the theme's own. */
    keywordColors: boolean;
    /** No paper: the chosen background shows, or whatever is behind a see-through window. */
    transparent: boolean;
    /** How much of the theme's background goes into the paper. */
    themeColorMix: number;
}

export const DEFAULT_PALETTE_TUNING: PaletteTuning = {
    swatches: true,
    songSheet: true,
    blocks: true,
    keywordColors: true,
    transparent: false,
    themeColorMix: 0.4,
};

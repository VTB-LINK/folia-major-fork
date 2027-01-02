import type { Theme } from '../../../types';
import { colorWithAlpha } from '../../../utils/colorMix';
import {
    adjustLightnessForContrast, adjustOklchLightnessForContrast, getRelativeLuminance, hexToOklch, mixHexColors, parseThemeColor, rgbToHex,
} from '../../../utils/themeColorMath';
import type { PaletteTuning } from './types';

// The sheet's colours: warm paper by day and dark ink by night with the theme's background mixed in, and every
// other colour the theme's own, moved only as far as it needs to be read on that paper.

const PAPER = { day: '#efe8da', night: '#0f1a1c' };
const TEXT_CONTRAST = 7;
const WORD_CONTRAST = 3.5;
/** Without paper a block brings its own, so its word is read over any background. */
const BACKING = 0.8;

export const paletteColors = (theme: Theme, tuning: Pick<PaletteTuning, 'themeColorMix' | 'transparent'>) => {
    const light = getRelativeLuminance(theme.backgroundColor) > 0.35;
    const paper = tuning.transparent
        ? theme.backgroundColor
        : mixHexColors(light ? PAPER.day : PAPER.night, theme.backgroundColor, tuning.themeColorMix);
    const known = new Map<string, string>();
    const readable = (color: string) => {
        const held = known.get(color);
        if (held) return held;
        const from = hexToOklch(color);
        const result = from ? adjustOklchLightnessForContrast(from, paper, WORD_CONTRAST) : color;
        known.set(color, result);
        return result;
    };
    const hex = (color: string) => {
        const parsed = parseThemeColor(color);
        return parsed ? rgbToHex(parsed).toUpperCase() : color;
    };
    const ink = adjustLightnessForContrast(theme.primaryColor, paper, TEXT_CONTRAST);
    return {
        light, paper, ink, readable,
        /** The block behind a word: a tint of its colour. */
        block: (color: string, strength: number) => tuning.transparent
            ? colorWithAlpha(mixHexColors(paper, color, strength), BACKING)
            : colorWithAlpha(color, strength),
        accent: readable(theme.accentColor),
        /** For a song nobody has coloured: its words take turns in these. */
        turns: [ink, readable(theme.accentColor), readable(theme.secondaryColor)],
        swatches: ([
            ['options.paletteSwatchBackground', theme.backgroundColor],
            ['options.paletteSwatchText', theme.primaryColor],
            ['options.paletteSwatchAccent', theme.accentColor],
            ['options.paletteSwatchSecondary', theme.secondaryColor],
        ] as const).map(([labelKey, color]) => ({ labelKey, color, hex: hex(color) })),
    };
};

export type PaletteColors = ReturnType<typeof paletteColors>;

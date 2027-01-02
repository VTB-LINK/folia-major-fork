import { defineVisualizerTuning, numberWithin } from '../tuningDefinition';
import { DEFAULT_PALETTE_TUNING, type PaletteTuning } from './types';

// Where the tuning is kept, and how a stored, imported or synced value becomes a whole, valid one.

declare module '../tuningDefinition' {
    interface VisualizerTuningSettings {
        paletteTuning: PaletteTuning;
        handleSetPaletteTuning: (patch: Partial<PaletteTuning>) => void;
        handleResetPaletteTuning: () => void;
    }
}

const SWITCHES = ['swatches', 'songSheet', 'blocks', 'keywordColors', 'transparent'] as const;

export const normalizePaletteTuning = (stored: unknown): PaletteTuning => {
    const values = (stored && typeof stored === 'object' ? stored : {}) as Partial<Record<keyof PaletteTuning, unknown>>;
    const tuning = { ...DEFAULT_PALETTE_TUNING };
    for (const key of SWITCHES) {
        const value = values[key];
        if (typeof value === 'boolean') tuning[key] = value;
    }
    tuning.themeColorMix = numberWithin(values.themeColorMix, DEFAULT_PALETTE_TUNING.themeColorMix, 0, 1);
    return tuning;
};

export default defineVisualizerTuning<PaletteTuning>({
    mode: 'palette',
    defaults: DEFAULT_PALETTE_TUNING,
    settingsKey: 'paletteTuning',
    settingsSetterKey: 'handleSetPaletteTuning',
    settingsResetterKey: 'handleResetPaletteTuning',
    storage: {
        key: 'palette_tuning',
        read: normalizePaletteTuning,
        merge: (held, patch) => normalizePaletteTuning({ ...held, ...patch }),
        resetNotice: 'notifications.paletteReset',
    },
});

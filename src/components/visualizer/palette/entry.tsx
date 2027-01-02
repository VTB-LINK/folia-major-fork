import React from 'react';
import { Blend, ListMusic, Palette } from 'lucide-react';
import { QuickControlToggle } from '../../shared/QuickControlChip';
import { defineVisualizer, type VisualizerQuickControlsProps } from '../definition';
import paletteTuning from './tuning';
import type { PaletteTuning } from './types';

// The sheet is its own paper, so it takes no shared background unless it is asked to be see-through.
const VisualizerPalette = React.lazy(() => import('./VisualizerPalette'));
// Loaded on demand: it reads the settings store, which itself knows the registry.
const PaletteSettingsPanel = React.lazy(() => import('./PaletteSettingsPanel'));

export default defineVisualizer({
    mode: 'palette',
    order: 29.35,
    usesWordSegmentation: true,
    labelKey: 'ui.visualizerPalette',
    labelFallback: 'Palette',
    previewSeed: 'palette',
    previewStartOffset: 1.2,
    background: props => paletteTuning.read(props.visualizerTunings).transparent
        ? props.background
        : { ...props.background, transparent: true },
    showsBackground: tunings => paletteTuning.read(tunings).transparent,
    glyph: (
        <>
            <path d="M3 4h5v5H3zM10 4h5v5h-5zM3 13h12v6H3z" />
            <path d="M19 4h2M19 8h2M19 12h2M19 16h2M19 20h2" />
        </>
    ),
    command: {
        title: 'Visualizer: Palette',
        description: 'The song printed as a colour sheet: theme swatches, large coloured words and the whole lyric',
        keywords: ['palette', 'swatch', 'color', 'colour', 'paper', '色卡', '调色板', '配色', '色块', '纸张'],
    },
    render: props => <VisualizerPalette {...props} tuning={paletteTuning.read(props.visualizerTunings)} />,
    renderSettingsPanel: props => (
        <React.Suspense fallback={null}>
            <PaletteSettingsPanel {...props} />
        </React.Suspense>
    ),
    renderQuickControls: ({ tuning, onTuningChange, t }: VisualizerQuickControlsProps<PaletteTuning>) => (
        <>
            <QuickControlToggle
                active={tuning.songSheet}
                label={t('options.paletteSongSheet')}
                onToggle={() => onTuningChange({ songSheet: !tuning.songSheet })}
            >
                <ListMusic size={14} />
            </QuickControlToggle>
            <QuickControlToggle
                active={tuning.keywordColors}
                label={t('options.paletteKeywordColors')}
                onToggle={() => onTuningChange({ keywordColors: !tuning.keywordColors })}
            >
                <Palette size={14} />
            </QuickControlToggle>
            <QuickControlToggle
                active={tuning.transparent}
                label={t('options.paletteTransparent')}
                onToggle={() => onTuningChange({ transparent: !tuning.transparent })}
            >
                <Blend size={14} />
            </QuickControlToggle>
        </>
    ),
});

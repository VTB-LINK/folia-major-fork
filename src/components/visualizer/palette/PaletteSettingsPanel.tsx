import React from 'react';
import { Group, type SettingsGroupDef } from '../../modal/settings/kit';
import type { VisualizerSettingsPanelProps } from '../definition';
import { percent, SliderRow, ToggleRow } from '../panelRows';
import type { PaletteTuning } from './types';

// The sheet's own settings: what is printed on it, and its colours.

const PAGE_GROUP: SettingsGroupDef = { id: 'vis-palette-page', titleKey: 'options.palettePageSection' };
const COLOR_GROUP: SettingsGroupDef = { id: 'vis-palette-color', titleKey: 'options.paletteColorSection' };

const PaletteSettingsPanel: React.FC<VisualizerSettingsPanelProps<PaletteTuning>> = ({
    t, tuning, onTuningChange, onSliderPointerDown, onSliderCommit,
}) => (
    <>
        <Group def={PAGE_GROUP}>
            <ToggleRow label={t('options.paletteSwatches')} checked={tuning.swatches} onChange={swatches => onTuningChange({ swatches })} />
            <ToggleRow label={t('options.paletteSongSheet')} checked={tuning.songSheet} onChange={songSheet => onTuningChange({ songSheet })} />
            <ToggleRow label={t('options.paletteBlocks')} checked={tuning.blocks} onChange={blocks => onTuningChange({ blocks })} />
        </Group>
        <Group def={COLOR_GROUP}>
            <ToggleRow
                label={t('options.paletteKeywordColors')}
                note={t('options.paletteKeywordColorsHint')}
                checked={tuning.keywordColors}
                onChange={keywordColors => onTuningChange({ keywordColors })}
            />
            <ToggleRow
                label={t('options.paletteTransparent')}
                note={t('options.paletteTransparentHint')}
                checked={tuning.transparent}
                onChange={transparent => onTuningChange({ transparent })}
            />
            <SliderRow
                label={t('options.paletteThemeColorMix')}
                note={t('options.paletteThemeColorMixHint')}
                value={tuning.themeColorMix}
                min={0}
                max={1}
                step={0.01}
                format={percent}
                disabled={tuning.transparent}
                onChange={themeColorMix => onTuningChange({ themeColorMix })}
                onDragStart={onSliderPointerDown}
                onDragEnd={onSliderCommit}
            />
        </Group>
    </>
);

export default PaletteSettingsPanel;

import React, { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { motion, useTransform, type MotionValue } from 'framer-motion';
import { useTranslation } from 'react-i18next';
import { usePlayerSubtitleBottomPx, usePlayerSubtitleYieldsToDock } from '../../../hooks/usePlayerBottomBarBottomPx';
import type { Line, Theme } from '../../../types';
import { formatTime } from '../../../utils/appPlaybackHelpers';
import { BUILTIN_FONT_STACKS, resolveThemeFontStack, resolveThemeFontWeight, resolveThemeTranslationFontStack } from '../../../utils/fontStacks';
import { resolveLyricSubtitleTracks, resolveSubtitleContentMode } from '../../../utils/lyrics/alternateText';
import { computeLyricPhase } from '../../scenes/engine/lyricPhase';
import type { VisualizerSharedProps } from '../definition';
import VisualizerShell from '../VisualizerShell';
import { paletteColors } from './colors';
import { sheetLayout } from './layout';
import { sungAt, verseOpacity } from './motion';
import PaletteSongSheet, { type WordColor } from './PaletteSongSheet';
import PaletteVerse from './PaletteVerse';
import type { PaletteTuning } from './types';
import { colorRanges, isReadable, paletteWords, type PaletteWord } from './words';

// A song printed as a colour sheet: the theme's swatches beside its title, the line being sung set large on
// blocks of its own colours, and the whole lyric down the side, coloured as far as it has been sung.

const NO_WORDS: PaletteWord[] = [];
/** The smallest text in a real window, in px. */
const MIN_FONT = 11;
const LABELS = resolveThemeTranslationFontStack({ fontStyle: 'sans' });
const CAPTION_CLEARANCE = 8;

/** The sheet's own faces where the listener has chosen none: an old-style roman, with a light Song for its Chinese. */
const sheetFont = (theme: Theme, display = false) => theme.fontFamily?.trim() || theme.fontFamilyStack?.length
    ? resolveThemeFontStack(theme)
    : resolveThemeFontStack({ fontStyle: 'serif', fontFamilyStack: display ? ['Georgia', 'Songti SC', 'SimSun'] : ['Georgia'] });

/** Which line is on the page and how many of its words have been sung; a new value only when either changes. */
const useSungSoFar = (currentTime: MotionValue<number>, lines: Line[], wordColors: Theme['wordColors'], still: boolean) => {
    const [state, setState] = useState({ index: -1, sung: 0 });
    useLayoutEffect(() => {
        let index = -2;
        let words = NO_WORDS;
        const read = () => {
            const time = currentTime.get();
            const { lineIndex } = computeLyricPhase(lines, time);
            if (lineIndex !== index) {
                index = lineIndex;
                words = index >= 0 ? paletteWords(lines[index], wordColors) : NO_WORDS;
            }
            let sung = 0;
            while (sung < words.length && time >= sungAt(words[sung], still)) sung++;
            setState(held => held.index === index && held.sung === sung ? held : { index, sung });
        };
        read();
        return currentTime.on('change', read);
    }, [currentTime, lines, still, wordColors]);
    return state;
};

/** How far into the song this is, of how long it runs. Written to the page once a second, not through React. */
const SongTime: React.FC<{ currentTime: MotionValue<number>; duration?: number }> = ({ currentTime, duration = 0 }) => {
    const ref = useRef<HTMLSpanElement>(null);
    useLayoutEffect(() => {
        const total = duration > 0 ? ` / ${formatTime(duration)}` : '';
        const write = () => {
            const text = formatTime(Math.max(0, currentTime.get())) + total;
            if (ref.current && ref.current.textContent !== text) ref.current.textContent = text;
        };
        write();
        return currentTime.on('change', write);
    }, [currentTime, duration]);
    return <span ref={ref} className="whitespace-nowrap tabular-nums" />;
};

const useBoxSize = () => {
    const ref = useRef<HTMLDivElement>(null);
    const [size, setSize] = useState({ width: 0, height: 0 });
    useLayoutEffect(() => {
        const box = ref.current;
        if (!box) return;
        const read = () => {
            const { clientWidth: width, clientHeight: height } = box;
            setSize(held => held.width === width && held.height === height ? held : { width, height });
        };
        read();
        const observer = new ResizeObserver(read);
        observer.observe(box);
        return () => observer.disconnect();
    }, []);
    return [ref, size] as const;
};

const VisualizerPalette: React.FC<VisualizerSharedProps & { tuning: PaletteTuning }> = props => {
    const { t } = useTranslation();
    const {
        currentTime, theme, subtitleTheme = theme, audioPower, audioBands, tuning,
        showText = true, lyricsFontScale = 1, subtitleFontScale = 1, hideTranslationSubtitle, subtitleContentMode, showSubtitleTranslation,
        songTitle, songArtist, songAlbum, seed, isPreviewMode, isPlayerChromeHidden,
    } = props;
    const lines = useMemo(() => props.lines.filter(line => isReadable(line.fullText)), [props.lines]);
    const still = Boolean(props.staticMode);
    const transparent = tuning.transparent || !isPreviewMode && Boolean(props.background?.transparent);
    const [pageRef, { width, height }] = useBoxSize();
    const colors = useMemo(
        () => paletteColors(theme, { transparent, themeColorMix: tuning.themeColorMix }),
        [theme, transparent, tuning.themeColorMix],
    );
    const wordColors = tuning.keywordColors ? theme.wordColors : undefined;
    const { index, sung } = useSungSoFar(currentTime, lines, wordColors, still);

    // A theme with no word colours still prints a coloured sheet: the words take turns in its own.
    const coloured = useMemo(() => lines.some(line => colorRanges(line, wordColors).length > 0), [lines, wordColors]);
    const wordColor = useCallback<WordColor>((word, i, row) => (
        word.color ? colors.readable(word.color) : coloured ? colors.ink : colors.turns[(row + i) % colors.turns.length]
    ), [coloured, colors]);

    const mode = hideTranslationSubtitle ? 'none' : resolveSubtitleContentMode(subtitleContentMode, showSubtitleTranslation);
    const captioned = useMemo(() => lines.some(line => resolveLyricSubtitleTracks(line, mode, isReadable).length > 0), [lines, mode]);
    const layout = useMemo(() => sheetLayout(width, height, {
        swatches: tuning.swatches, songSheet: tuning.songSheet, caption: captioned, minFont: isPreviewMode ? 0 : MIN_FONT,
    }), [captioned, height, isPreviewMode, tuning.songSheet, tuning.swatches, width]);

    const line = index < 0 ? undefined : lines.at(index);
    const words = useMemo(() => line ? paletteWords(line, wordColors) : NO_WORDS, [line, wordColors]);
    const verseColor = useCallback((word: PaletteWord, i: number) => wordColor(word, i, index), [index, wordColor]);
    const tracks = words.length ? resolveLyricSubtitleTracks(line, mode, isReadable) : [];

    // Under the verse, and lifted clear of the player's bar while that is shown.
    const barBottom = usePlayerSubtitleBottomPx(Boolean(isPlayerChromeHidden) || Boolean(isPreviewMode));
    const yieldsToDock = usePlayerSubtitleYieldsToDock();
    const captionFloor = layout.caption?.bottom ?? 0;
    const captionBottom = useTransform(barBottom, value => layout.tall || isPreviewMode ? captionFloor : Math.max(captionFloor, value + CAPTION_CLEARANCE));

    const captionOpacity = useTransform(currentTime, time => line ? verseOpacity(line, lines[index + 1], time) : 0);

    const { u, swatch, title, caption } = layout;
    const face = sheetFont(theme, true);
    const plain = resolveThemeFontWeight(theme, 400);
    const label: React.CSSProperties = { fontFamily: LABELS, fontWeight: plain, letterSpacing: '.16em', lineHeight: 1, fontSize: layout.label };
    const quiet = { color: colors.ink, opacity: 0.7 };
    const rule = { left: layout.pad, right: layout.pad, height: 1, background: colors.ink, opacity: 0.3 };
    const count = `${String(Math.max(0, index + 1)).padStart(2, '0')} / ${String(lines.length).padStart(2, '0')}`;

    return (
        <VisualizerShell theme={theme} audioPower={audioPower} audioBands={audioBands} sharedProps={props} renderBackground={tuning.transparent}>
            <div
                ref={pageRef}
                className="pointer-events-none absolute inset-0 select-none overflow-hidden transition-colors duration-700"
                style={{ background: transparent ? undefined : colors.paper, color: colors.ink }}
            >
                {showText && width > 0 && height > 0 && (
                    <>
                        <div className="absolute flex items-end justify-between" style={{ ...label, left: layout.pad, right: layout.pad, bottom: height - layout.header + 22 * u, gap: 40 * u }}>
                            <span className="truncate" style={{ lineHeight: 1.3, marginBottom: '-.15em' }}>{songAlbum || songTitle}</span>
                            <span className="shrink-0 whitespace-nowrap" style={{ ...quiet, lineHeight: 1.3, marginBottom: '-.15em' }}>{theme.name}</span>
                        </div>
                        <div className="absolute" style={{ ...rule, top: layout.header }} />
                        <div className="absolute" style={{ ...rule, top: layout.footer }} />
                        <div className="absolute flex justify-between" style={{ ...label, ...quiet, left: layout.pad, right: layout.pad, top: layout.footer + 15 * u, gap: 40 * u }}>
                            <span className="whitespace-nowrap tabular-nums">{count}</span>
                            <SongTime currentTime={currentTime} duration={props.duration} />
                        </div>

                        {swatch && colors.swatches.map(({ labelKey, color, hex }, k) => (
                            <motion.div
                                key={`${seed}-${colors.light}-${labelKey}`}
                                className="absolute"
                                style={{ left: swatch.x + k * (swatch.size + swatch.gap), top: swatch.y, width: swatch.size }}
                                initial={still ? false : { opacity: 0, scale: 0.7 }}
                                animate={{ opacity: 1, scale: 1 }}
                                transition={{ delay: 0.12 * k, type: 'spring', stiffness: 420, damping: 22 }}
                            >
                                <div
                                    className="transition-colors duration-700"
                                    style={{ height: swatch.size, background: color, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${colors.ink} 25%, transparent)` }}
                                />
                                <div
                                    className="flex flex-wrap items-baseline justify-between overflow-hidden whitespace-nowrap"
                                    style={{ marginTop: 12 * u, fontFamily: LABELS, fontWeight: plain, fontSize: swatch.font, lineHeight: 1.35, height: swatch.font * 1.35 }}
                                >
                                    <span style={{ opacity: 0.75 }}>{t(labelKey)}</span>
                                    <span style={{ fontFamily: BUILTIN_FONT_STACKS.mono, fontSize: '.88em', opacity: 0.6 }}>{hex}</span>
                                </div>
                            </motion.div>
                        ))}

                        <div className="absolute flex flex-col justify-end" style={{ left: title.x, top: title.y, width: title.width, height: title.height }}>
                            <div className="truncate" style={{ fontFamily: face, fontWeight: plain, fontSize: title.font, lineHeight: 1.3, letterSpacing: '.05em' }}>
                                {songTitle}
                            </div>
                            <div className="truncate" style={{ fontFamily: LABELS, fontWeight: plain, fontSize: title.sub, lineHeight: 1.4, opacity: 0.7 }}>
                                {songArtist}
                            </div>
                        </div>

                        {line && words.length > 0 && (
                            <PaletteVerse
                                key={index}
                                currentTime={currentTime}
                                line={line}
                                next={lines[index + 1]}
                                words={words}
                                wordColor={verseColor}
                                coloured={coloured}
                                colors={colors}
                                box={layout.verse}
                                scale={lyricsFontScale}
                                fontFamily={sheetFont(theme)}
                                fontWeight={resolveThemeFontWeight(theme, 700)}
                                blocks={tuning.blocks}
                                still={still}
                            />
                        )}

                        {caption && tracks.length > 0 && (
                            <motion.div
                                className="absolute"
                                style={{ left: caption.x, width: caption.width, bottom: captionBottom, opacity: captionOpacity, fontFamily: sheetFont(subtitleTheme, true), fontWeight: resolveThemeFontWeight(subtitleTheme, 400) }}
                            >
                                <div className="transition-opacity duration-300" style={{ opacity: yieldsToDock ? 0 : 1 }}>
                                    <div style={{ width: 66 * u, height: Math.max(2, 3 * u), marginBottom: 20 * u, background: colors.accent }} />
                                    {tracks.map(({ role, text }) => (
                                        <div
                                            key={role}
                                            className="line-clamp-2"
                                            data-subtitle-track={role}
                                            style={{
                                                fontSize: (role === 'romanization' && tracks.length > 1 ? caption.minor : caption.font) * subtitleFontScale,
                                                lineHeight: 1.35,
                                                opacity: role === 'romanization' && tracks.length > 1 ? 0.7 : 1,
                                            }}
                                        >
                                            {text}
                                        </div>
                                    ))}
                                </div>
                            </motion.div>
                        )}

                        {layout.list && (
                            <PaletteSongSheet
                                lines={lines}
                                current={index}
                                sung={sung}
                                wordColors={wordColors}
                                wordColor={wordColor}
                                coloured={coloured}
                                colors={colors}
                                box={layout.list}
                                fontFamily={sheetFont(theme)}
                                fontWeight={plain}
                                blocks={tuning.blocks}
                                still={still}
                            />
                        )}
                    </>
                )}
            </div>
        </VisualizerShell>
    );
};

export default VisualizerPalette;

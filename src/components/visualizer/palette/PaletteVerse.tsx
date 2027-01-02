import React, { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { clearCache, measureNaturalWidth, prepareWithSegments } from '@chenglou/pretext';
import type { MotionValue } from 'framer-motion';
import type { Line } from '../../../types';
import { BLOCK_TINT, type PaletteColors } from './colors';
import { BLOCK_PAD, fitVerse, VERSE_LEADING, wordGap, type SheetLayout } from './layout';
import { verseOpacity, wordMotion } from './motion';
import { RIGHT_TO_LEFT, type PaletteWord } from './words';

// The line being sung, set large. React lays it out once per line; the clock then writes two numbers on each
// word that is moving, and on no other.

const MEASURE = 100;
/** The block and its corner: how high the line box stands above the letters, and how large the corner is, in em. */
const DROP = 0.05;
const CORNER = 0.16;

const createMeasure = () => (text: string, weight: number, family: string) =>
    measureNaturalWidth(prepareWithSegments(text, `${weight} ${MEASURE}px ${family}`)) / MEASURE;

/** Widths in em. A new function when a font arrives, so what was measured with its fallback is measured again. */
const useMeasure = () => {
    const [measure, setMeasure] = useState(createMeasure);
    useLayoutEffect(() => {
        const arrived = () => {
            clearCache();
            setMeasure(createMeasure);
        };
        document.fonts.addEventListener('loadingdone', arrived);
        return () => document.fonts.removeEventListener('loadingdone', arrived);
    }, []);
    return measure;
};

interface PaletteVerseProps {
    currentTime: MotionValue<number>;
    line: Line;
    next?: Line;
    words: PaletteWord[];
    wordColor: (word: PaletteWord, index: number) => string;
    /** The song has colours of its own, so a word without one stays in the background. */
    coloured: boolean;
    colors: PaletteColors;
    box: SheetLayout['verse'];
    scale: number;
    fontFamily: string;
    fontWeight: number;
    blocks: boolean;
    still: boolean;
}

const PaletteVerse: React.FC<PaletteVerseProps> = ({
    currentTime, line, next, words, wordColor, coloured, colors, box, scale, fontFamily, fontWeight, blocks, still,
}) => {
    const rootRef = useRef<HTMLDivElement>(null);
    const wordRefs = useRef<(HTMLSpanElement | null)[]>([]);
    const measure = useMeasure();
    const widths = useMemo(
        () => words.map(word => ({ width: measure(word.text, fontWeight, fontFamily), spaced: word.spaced })),
        [fontFamily, fontWeight, measure, words],
    );
    const { size, rows } = useMemo(() => fitVerse(widths, { ...box, font: box.font * scale }), [box, scale, widths]);
    const rtl = RIGHT_TO_LEFT.test(line.fullText);

    useLayoutEffect(() => {
        const written: string[] = [];
        const draw = () => {
            const time = currentTime.get();
            if (rootRef.current) rootRef.current.style.opacity = String(verseOpacity(line, next, time));
            words.forEach((word, i) => {
                const { shown, paint } = wordMotion(word, time, still);
                const state = `${shown.toFixed(3)} ${paint.toFixed(3)}`;
                const node = wordRefs.current[i];
                if (!node || written[i] === state) return;
                written[i] = state;
                node.style.setProperty('--shown', shown.toFixed(3));
                node.style.setProperty('--paint', paint.toFixed(3));
            });
        };
        draw();
        return currentTime.on('change', draw);
    }, [currentTime, line, next, rows, still, words]);

    const origin = rtl ? 'right top' : 'left top';
    const unpainted = 'calc((1 - var(--paint)) * 100% - .1em)';
    return (
        <div
            ref={rootRef}
            dir={rtl ? 'rtl' : 'ltr'}
            className="absolute flex flex-col justify-center"
            style={{
                left: box.x, top: box.y, width: box.width, height: box.height,
                fontFamily, fontWeight, fontSize: size, lineHeight: VERSE_LEADING, color: colors.ink, opacity: 0,
            }}
        >
            {rows.map((from, row) => (
                <div key={from} className="whitespace-nowrap">
                    {words.slice(from, rows[row + 1]).map((word, i) => {
                        const index = from + i;
                        const color = wordColor(word, index);
                        return (
                            <span
                                key={index}
                                ref={node => { wordRefs.current[index] = node; }}
                                className="relative inline-block"
                                style={{
                                    marginInlineStart: i ? `${wordGap(word)}em` : undefined,
                                    ['--shown' as string]: 0,
                                    ['--paint' as string]: 0,
                                }}
                            >
                                {blocks && (
                                    <span
                                        aria-hidden
                                        className="absolute"
                                        style={{
                                            insetInline: `${-BLOCK_PAD}em`, top: `${DROP}em`, bottom: `${0.02 - DROP}em`,
                                            background: colors.block(color, BLOCK_TINT.verse * (coloured && !word.color ? BLOCK_TINT.uncoloured : 1)), transform: 'scaleX(var(--paint))', transformOrigin: origin,
                                        }}
                                    />
                                )}
                                {blocks && (
                                    <span
                                        aria-hidden
                                        className="absolute"
                                        style={{
                                            insetInlineStart: `${-BLOCK_PAD}em`, top: `${DROP}em`, width: `${CORNER}em`, height: `${CORNER}em`,
                                            background: color, transform: 'scale(var(--paint))', transformOrigin: origin,
                                        }}
                                    />
                                )}
                                <span
                                    className="relative block"
                                    style={{ opacity: 'var(--shown)', transform: 'translateY(calc((1 - var(--shown)) * .25em))' }}
                                >
                                    {word.text}
                                    <span
                                        aria-hidden
                                        className="absolute inset-0"
                                        style={{ clipPath: `inset(-.3em ${rtl ? '-.1em' : unpainted} -.3em ${rtl ? unpainted : '-.1em'})` }}
                                    >
                                        {word.runs.map((run, k) => (
                                            <span key={k} style={{ color: run.color ? colors.readable(run.color) : color }}>{run.text}</span>
                                        ))}
                                    </span>
                                </span>
                            </span>
                        );
                    })}
                </div>
            ))}
        </div>
    );
};

export default memo(PaletteVerse);

import React, { memo, useLayoutEffect, useMemo, useRef } from 'react';
import type { MotionValue } from 'framer-motion';
import type { Line, Theme } from '../../../types';
import { colorWithAlpha } from '../../../utils/colorMix';
import { BLOCK_TINT, type PaletteColors } from './colors';
import { BLOCK_PAD, sheetScroll, type SheetLayout } from './layout';
import { scrollProgress } from './motion';
import { paletteWords, type PaletteWord } from './words';

// The whole song down the side, one row a line, coloured as far as it has been sung. Only the rows on show
// and a screenful on each side of them are in the page.

const UNSUNG = 0.48;

export type WordColor = (word: PaletteWord, index: number, row: number) => string;

interface RowProps {
    line: Line;
    row: number;
    top: number;
    height: number;
    wordColors: Theme['wordColors'];
    wordColor: WordColor;
    coloured: boolean;
    colors: PaletteColors;
    /** Words of this row already sung; a row above the current one has them all. */
    sung: number;
    blocks: boolean;
}

const SheetRow = memo(({ line, row, top, height, wordColors, wordColor, coloured, colors, sung, blocks }: RowProps) => {
    const words = useMemo(() => paletteWords(line, wordColors), [line, wordColors]);
    return (
        <div dir="auto" className="absolute inset-x-0 truncate" style={{ top, height, lineHeight: `${height}px` }}>
            {words.map((word, i) => {
                const done = i < sung;
                const color = done ? wordColor(word, i, row) : undefined;
                return (
                    <span
                        key={i}
                        style={{
                            padding: `.1em ${BLOCK_PAD}em`,
                            color,
                            opacity: done ? 1 : UNSUNG,
                            background: blocks && color ? colors.block(color, BLOCK_TINT.sheet * (coloured && !word.color ? BLOCK_TINT.uncoloured : 1)) : undefined,
                        }}
                    >
                        {done
                            ? word.runs.map((run, k) => <span key={k} style={{ color: run.color ? colors.readable(run.color) : undefined }}>{run.text}</span>)
                            : word.text}
                    </span>
                );
            })}
        </div>
    );
});
SheetRow.displayName = 'SheetRow';

interface PaletteSongSheetProps {
    currentTime: MotionValue<number>;
    lines: Line[];
    current: number;
    sung: number;
    wordColors: Theme['wordColors'];
    wordColor: WordColor;
    coloured: boolean;
    colors: PaletteColors;
    box: NonNullable<SheetLayout['list']>;
    fontFamily: string;
    fontWeight: number;
    blocks: boolean;
    still: boolean;
}

const PaletteSongSheet: React.FC<PaletteSongSheetProps> = ({
    currentTime, lines, current, sung, wordColors, wordColor, coloured, colors, box, fontFamily, fontWeight, blocks, still,
}) => {
    const visible = Math.max(1, Math.floor(box.height / box.row));
    const first = sheetScroll(current, lines.length, visible);
    const from = Math.max(0, first - visible);
    const to = Math.min(lines.length, first + visible * 2);
    const stripRef = useRef<HTMLDivElement>(null);

    // The sheet moves on with the line's own start, so a seek lands where playing would have brought it.
    const before = sheetScroll(current - 1, lines.length, visible);
    const start = current < 0 ? -Infinity : lines.at(current)?.startTime ?? -Infinity;
    useLayoutEffect(() => {
        let written = '';
        const draw = () => {
            const row = before + (first - before) * scrollProgress(start, currentTime.get(), still);
            const transform = `translateY(${(-row * box.row).toFixed(2)}px)`;
            if (!stripRef.current || transform === written) return;
            written = transform;
            stripRef.current.style.transform = transform;
        };
        draw();
        return currentTime.on('change', draw);
    }, [before, box.row, currentTime, first, start, still]);

    return (
        <div
            className="absolute overflow-hidden"
            style={{ left: box.x, top: box.y, width: box.width, height: visible * box.row, fontFamily, fontWeight, fontSize: box.font, color: colors.ink }}
        >
            <div ref={stripRef} className="absolute inset-0">
                {current >= 0 && (
                    <div
                        className="absolute inset-x-0"
                        style={{ top: current * box.row, height: box.row, background: colorWithAlpha(colors.ink, colors.light ? 0.07 : 0.1) }}
                    />
                )}
                <div className="absolute inset-y-0" style={{ insetInline: box.inset }}>
                    {lines.slice(from, to).map((line, i) => {
                        const row = from + i;
                        return (
                            <SheetRow
                                key={row}
                                line={line}
                                row={row}
                                top={row * box.row}
                                height={box.row}
                                wordColors={wordColors}
                                wordColor={wordColor}
                                coloured={coloured}
                                colors={colors}
                                sung={row < current ? Infinity : row === current ? sung : 0}
                                blocks={blocks}
                            />
                        );
                    })}
                </div>
            </div>
        </div>
    );
};

export default memo(PaletteSongSheet);

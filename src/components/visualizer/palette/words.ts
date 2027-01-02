import type { Line, Theme } from '../../../types';
import { buildLineGraphemeTimeline } from '../../../utils/lyrics/graphemeTiming';
import { isValidWordSegmentation, segmentLyricWords } from '../../../utils/lyrics/wordSegmentation';
import { colorsOf } from '../lyricColors';
import { buildWordColorRanges, type WordColorRange } from '../wordColoring';

// A lyric line as the words the sheet prints: each with its time, its colour and the gap before it.

export interface PaletteWord {
    text: string;
    start: number;
    end: number;
    /** The source has a space before this word. */
    spaced: boolean;
    /** The word in runs of one colour; undefined is a run the theme leaves uncoloured. */
    runs: { text: string; color?: string }[];
    /** The first colour in the word, for the block behind it. */
    color?: string;
}

const READABLE = /[\p{L}\p{N}]/u;
// Scripts written without spaces: a word boundary inside them stays a boundary on the sheet.
const STARTS_UNSPACED = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const ENDS_UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}][^\p{L}\p{N}]*$/u;
const OPENING = /^[\p{Ps}\p{Pi}]/u;
/** The first letter decides, as `dir="auto"` does. */
export const RIGHT_TO_LEFT = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}]/u;

/** Placeholder lines (the parser's `......` in a long gap, `//`, `♪`) are not printed at all. */
export const isReadable = (text: string) => READABLE.test(text);

/** Where the line's colours are: the whole song's when this line has them, the theme's keywords otherwise. */
export const colorRanges = (line: Line, wordColors: Theme['wordColors']): WordColorRange[] => {
    const song = colorsOf(wordColors);
    return song?.hasLine?.(line) ? song.getRanges(line) : buildWordColorRanges(line.fullText, wordColors?.slice());
};

const colorRuns = (text: string, offset: number, ranges: WordColorRange[]) => {
    const runs: PaletteWord['runs'] = [];
    let at = offset;
    const end = offset + text.length;
    for (const range of ranges) {
        const from = Math.max(at, range.startOffset);
        const to = Math.min(end, range.endOffset);
        if (from >= to) continue;
        if (from > at) runs.push({ text: text.slice(at - offset, from - offset) });
        runs.push({ text: text.slice(from - offset, to - offset), color: range.color });
        at = to;
    }
    if (at < end) runs.push({ text: text.slice(at - offset) });
    return runs;
};

/** Punctuation stays with its word, and a word of a spaced script is cut only where the listener cut it (`Tick-tock`, `'round`). */
export const paletteWords = (line: Line, wordColors: Theme['wordColors']): PaletteWord[] => {
    const spans: { from: number; to: number; spaced: boolean }[] = [];
    let spaced = false;
    const chosen = isValidWordSegmentation(line.fullText, line.wordSegments);
    for (const { segment, index } of segmentLyricWords(line)) {
        if (!segment.trim()) {
            spaced = true;
            continue;
        }
        const last = spans.at(-1);
        const held = last ? line.fullText.slice(last.from, last.to) : '';
        const cut = !last || spaced || OPENING.test(segment)
            || isReadable(segment) && isReadable(held) && (chosen || STARTS_UNSPACED.test(segment) || ENDS_UNSPACED.test(held));
        if (cut) spans.push({ from: index, to: index + segment.length, spaced });
        else last.to = index + segment.length;
        spaced = false;
    }

    const ranges = colorRanges(line, wordColors);
    const timeline = buildLineGraphemeTimeline(line);
    let offset = 0;
    let cursor = 0;
    return spans.map(({ from, to, spaced: gap }) => {
        while (cursor < timeline.length && offset + timeline[cursor].char.length <= from) offset += timeline[cursor++].char.length;
        const first = timeline.at(cursor);
        while (cursor < timeline.length && offset + timeline[cursor].char.length < to) offset += timeline[cursor++].char.length;
        const last = timeline.at(cursor) ?? first;
        const text = line.fullText.slice(from, to);
        const runs = colorRuns(text, from, ranges);
        const start = Math.max(line.startTime, first?.startTime ?? line.startTime);
        return { text, start, end: Math.max(start, last?.endTime ?? line.endTime), spaced: gap, runs, color: runs.find(run => run.color)?.color };
    });
};

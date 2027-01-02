import type { Line } from '../../../types';
import { sheetScroll } from './layout';
import type { PaletteWord } from './words';

// What the song clock alone says about the page: how far a word is in, and whether its verse still stands.
// Nothing here runs on its own time, so a pause, a seek or an export step gives the same picture.

const RISE = 0.2;
/** A word is there first, then its colour is laid over it. */
const PAINT_LAG = 0.1;
const PAINT = { min: 0.22, max: 0.7 };
/** A silence up to this long is a breath: the verse stands until the next one. */
const BREATH = 1.6;
const LINGER = 0.9;
const FADE = 0.4;
const SCROLL = 0.6;

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const settle = (value: number) => 1 - (1 - clamp01(value)) ** 3;

/** `shown`: risen into place. `paint`: how much of it its colour covers. Both 0 to 1. */
export const wordMotion = (word: Pick<PaletteWord, 'start' | 'end'>, time: number, still = false) => {
    const age = time - word.start;
    if (age < 0) return { shown: 0, paint: 0 };
    if (still) return { shown: 1, paint: 1 };
    const span = Math.min(PAINT.max, Math.max(PAINT.min, word.end - word.start));
    return { shown: settle(age / RISE), paint: settle((age - PAINT_LAG) / span) };
};

/**
 * The row at the top of the song sheet. Every line moves the sheet on from its own start, and lines that start
 * close together add up, so the sheet never jumps while the song plays and a seek lands where playing would have.
 */
export const sheetRow = (lines: readonly Pick<Line, 'startTime'>[], current: number, visible: number, time: number, still = false) => {
    let row = sheetScroll(current, lines.length, visible);
    if (still) return row;
    for (let i = current; i >= 0 && time - lines[i].startTime < SCROLL; i--) {
        const step = sheetScroll(i, lines.length, visible) - sheetScroll(i - 1, lines.length, visible);
        row -= step * (1 - settle((time - lines[i].startTime) / SCROLL));
    }
    return row;
};

/** When the colour reaches a word: from here on the song sheet counts it as sung. */
export const sungAt = (word: Pick<PaletteWord, 'start'>, still = false) => word.start + (still ? 0 : PAINT_LAG);

/** The verse is hard-cut to the next one, and leaves the page before a longer silence. */
export const verseOpacity = (line: Line, next: Line | undefined, time: number) => {
    if (time < line.startTime) return 0;
    const end = Math.max(line.endTime, line.renderHints?.renderEndTime ?? 0);
    if (next && next.startTime - end <= BREATH) return 1;
    return 1 - clamp01((time - end - LINGER) / FADE);
};

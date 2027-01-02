// Where everything stands on the sheet, and how large a verse is set. Numbers only, so both are tested without a page.
// The wide sheet is drawn on 1920 x 1080 units, the tall one on 1080 x 1920.

export interface SheetParts {
    swatches: boolean;
    songSheet: boolean;
    /** Some line of the song has a translation or romanization to set under the verse. */
    caption: boolean;
    /** Some line has both, so the caption may be a romanization above a translation. */
    captionPair?: boolean;
    captionScale?: number;
    /** Where the caption may start, in px from the bottom: above the player's bar, whether that is showing or not. */
    captionFloor?: number;
    /** The smallest text, in px: a small window keeps it readable, a picture of the style does not need it. */
    minFont?: number;
}

const BREAK = 1.1;
/** Line height of the verse, and the gap between two of its words, in em. */
export const VERSE_LEADING = 1.13;
export const SPACED_GAP = 0.27;
export const UNSPACED_GAP = 0.3;
/** How far a block reaches past its word on either side, in em. */
export const BLOCK_PAD = 0.14;
const SMALLEST = 0.16;
export const CAPTION_LEADING = 1.35;
/** The bar's clearance takes no more than this much of the height; one lifted higher has the caption under it where that fits. */
const MAX_CLEARANCE = 0.35;
const BAR_HEIGHT = 88;

export const sheetLayout = (width: number, height: number, parts: SheetParts) => {
    const tall = width < height * BREAK;
    const min = parts.minFont ?? 0;
    const u = tall ? Math.min(width / 1080, height / 1500) : Math.min(width / 1920, height / 1080);
    const font = (size: number) => Math.max(size * u, min);
    const pad = tall ? width * 0.065 : width * 0.05;
    const right = width - pad;

    const row = font(tall ? 26 : 19) * 1.45;
    const listTop = tall ? height * 0.7 : 122 * u;
    const list = parts.songSheet ? {
        x: tall ? pad : width * 0.68,
        y: listTop,
        width: right - (tall ? pad : width * 0.68),
        height: height - (tall ? 110 : 76) * u - listTop,
        row,
        font: row / 1.45,
        inset: 24 * u,
    } : null;
    const columnRight = list && !tall ? list.x - 24 * u : right;

    const size = (tall ? 150 : 132) * u;
    const gap = (tall ? 24 : 20) * u;
    const top = (tall ? 140 : 130) * u;
    const swatch = parts.swatches ? { x: pad, y: top, size, gap, font: font(tall ? 20 : 16) } : null;
    const beside = swatch && !tall ? pad + 4 * size + 3 * gap + 46 * u : pad;
    const titleTop = swatch && tall ? top + size + 74 * u : top;
    const title = {
        x: beside, y: titleTop,
        width: Math.max(0, columnRight - beside), height: size,
        font: font(tall ? 68 : 60), sub: font(tall ? 27 : 19),
    };

    const verseTop = swatch || tall ? titleTop + size + (tall ? 60 : 76) * u : top + size + 20 * u;
    const scale = parts.captionScale ?? 1;
    const captionFont = font(tall ? 42 : 38) * scale;
    const captionRule = 23 * u;
    const captionMinor = font(tall ? 28 : 24) * scale;
    // A long translation wraps once; a romanization stands above it in one row.
    const captionHeight = parts.caption ? captionRule + CAPTION_LEADING * (2 * captionFont + (parts.captionPair ? captionMinor : 0)) : 0;
    const barTop = parts.caption ? parts.captionFloor ?? 0 : 0;
    const clearance = barTop - BAR_HEIGHT >= 96 * u + captionHeight ? 0 : Math.min(barTop, height * MAX_CLEARANCE);
    const floor = tall && list ? list.y - 60 * u : height - Math.max(96 * u, clearance);
    return {
        tall, u, pad,
        label: font(tall ? 22 : 19),
        header: (tall ? 92 : 78) * u,
        footer: height - (tall ? 72 : 50) * u,
        swatch, title, list,
        verse: {
            x: pad, y: verseTop,
            width: (list && !tall ? list.x - 74 * u : right) - pad,
            height: Math.max(0, floor - captionHeight - (parts.caption ? 24 * u : 0) - verseTop),
            font: (tall ? 132 : 150) * u,
        },
        caption: parts.caption ? {
            x: pad, width: columnRight - pad,
            bottom: height - floor, height: captionHeight, rule: captionRule,
            font: captionFont, minor: captionMinor,
        } : null,
    };
};

export type SheetLayout = ReturnType<typeof sheetLayout>;

interface VerseWord {
    /** Width in em. */
    width: number;
    spaced: boolean;
}

export const wordGap = (word: Pick<VerseWord, 'spaced'>) => word.spaced ? SPACED_GAP : UNSPACED_GAP;

/**
 * The largest size, up to `font`, at which the words stand in rows inside the box: first index of every row.
 * A word never breaks; one wider than the box brings the size down. `SMALLEST` of `font` is the floor.
 */
export const fitVerse = (words: readonly VerseWord[], box: { width: number; height: number; font: number }) => {
    const rowsAt = (size: number) => {
        const limit = box.width / size;
        const rows = [0];
        let x = 0;
        words.forEach((word, i) => {
            const gap = i === rows.at(-1) ? 0 : wordGap(word);
            if (i && x + gap + word.width > limit) {
                rows.push(i);
                x = word.width;
            } else x += gap + word.width;
        });
        return rows;
    };
    const widest = Math.max(0.001, ...words.map(word => word.width));
    const floor = box.font * SMALLEST;
    let size = Math.max(floor, Math.min(box.font, box.width / widest));
    let rows = rowsAt(size);
    while (size > floor && rows.length * VERSE_LEADING * size > box.height) {
        size = Math.max(floor, size * 0.95);
        rows = rowsAt(size);
    }
    return { size, rows };
};

/** First row of the song sheet on show: the line being sung stays a little above the middle, and the ends stay full. */
export const sheetScroll = (current: number, total: number, visible: number) =>
    Math.max(0, Math.min(Math.round(Math.max(0, current) - visible * 0.4), total - visible));

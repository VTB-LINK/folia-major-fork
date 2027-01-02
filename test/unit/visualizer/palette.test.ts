import { describe, expect, it } from 'vitest';
import type { Line, Theme } from '@/types';
import { BLOCK_TINT, paletteColors } from '@/components/visualizer/palette/colors';
import { fitVerse, sheetLayout, sheetScroll, VERSE_LEADING, wordGap } from '@/components/visualizer/palette/layout';
import { sheetRow, sungAt, verseOpacity, wordMotion } from '@/components/visualizer/palette/motion';
import { isReadable, paletteWords, RIGHT_TO_LEFT } from '@/components/visualizer/palette/words';
import { getContrastRatio, mixHexColors } from '@/utils/themeColorMath';

// The colour sheet's arithmetic: how a line becomes words, when they show, and where everything stands.

const line = (fullText: string, startTime = 10, endTime = 14, words: Line['words'] = []): Line => ({ fullText, startTime, endTime, words });
const texts = (fullText: string) => paletteWords(line(fullText), undefined).map(word => word.text);
const theme = (colors: Partial<Theme>): Theme => ({
    name: '', backgroundColor: '#ebf0e9', primaryColor: '#1c2d2d', accentColor: '#ba3937', secondaryColor: '#51635f',
    fontStyle: 'sans', animationIntensity: 'normal', ...colors,
});

describe('paletteWords', () => {
    it('keeps punctuation, contractions and hyphens with their word', () => {
        expect(texts("Merry go 'round, it’s Tick-tock!")).toEqual(['Merry', 'go', "'round,", 'it’s', 'Tick-tock!']);
    });

    it('cuts Chinese by words and starts a new one at an opening quote', () => {
        const words = texts('他说「世界」，还没醒来');
        expect(words.join('')).toBe('他说「世界」，还没醒来');
        expect(words).toContain('「世界」，');
        expect(words.length).toBeGreaterThan(3);
    });

    it('follows the split the listener saved', () => {
        const saved = { ...line('把影子折进信封'), wordSegments: ['把影子', '折进信封'] };
        expect(paletteWords(saved, undefined).map(word => word.text)).toEqual(['把影子', '折进信封']);
        const korean = { ...line('사랑해요 Tick-tock'), wordSegments: ['사랑', '해요 ', 'Tick-tock'] };
        expect(paletteWords(korean, undefined).map(word => word.text)).toEqual(['사랑', '해요', 'Tick-tock']);
        expect(texts('사랑해요')).toEqual(['사랑해요']);
    });

    it('takes each word\'s time from the source, and spreads a line without word times', () => {
        const timed = line('Black lace', 10, 14, [
            { text: 'Black ', startTime: 10.5, endTime: 11 }, { text: 'lace', startTime: 12, endTime: 13.5 },
        ]);
        expect(paletteWords(timed, undefined)).toMatchObject([{ start: 10.5, spaced: false }, { start: 12, end: 13.5, spaced: true }]);
        const spread = paletteWords(line('one two three'), undefined).map(word => word.start);
        expect(spread).toEqual([...spread].sort((a, b) => a - b));
        expect(spread[2]).toBeLessThan(14);
    });

    it('colours the runs the theme names and leaves the rest', () => {
        const [first, second] = paletteWords(line('red lace'), [{ word: 'red', color: '#ff0000' }]);
        expect(first).toMatchObject({ color: '#ff0000', runs: [{ text: 'red', color: '#ff0000' }] });
        expect(second.color).toBeUndefined();
        expect(second.runs.map(run => run.text).join('')).toBe('lace');
    });

    it('reads a line in the direction of its first letter', () => {
        expect(RIGHT_TO_LEFT.test('I love حبيبي')).toBe(false);
        expect(RIGHT_TO_LEFT.test('"يا ليل" la')).toBe(true);
    });

    it('knows the parser\'s placeholder lines', () => {
        expect(['......', '//', '♪'].some(isReadable)).toBe(false);
        expect(isReadable('夜')).toBe(true);
    });
});

describe('motion', () => {
    const word = { start: 2, end: 2.5 };

    it('is nothing before the word, whole after it, and the word comes before its colour', () => {
        expect(wordMotion(word, 1.99)).toEqual({ shown: 0, paint: 0 });
        const early = wordMotion(word, 2.08);
        expect(early.shown).toBeGreaterThan(0);
        expect(early.paint).toBe(0);
        expect(wordMotion(word, 4)).toEqual({ shown: 1, paint: 1 });
        expect(sungAt(word)).toBeGreaterThan(2);
    });

    it('has no way in when still', () => {
        expect(wordMotion(word, 2, true)).toEqual({ shown: 1, paint: 1 });
        expect(sungAt(word, true)).toBe(2);
    });

    it('moves the song sheet on from the start of each line, without a jump where lines start together', () => {
        const starts = [...Array.from({ length: 20 }, (_, i) => i * 3), 60, 60, 60.1, ...Array.from({ length: 20 }, (_, i) => 64 + i * 3)];
        const lines = starts.map(startTime => ({ startTime }));
        const at = (time: number, still = false) => sheetRow(lines, starts.filter(start => start <= time).length - 1, 10, time, still);
        expect(at(-1)).toBe(0);
        expect(at(57 + 2)).toBe(15);
        expect(at(60, true)).toBe(17);
        for (let time = 50; time < 70; time += 1 / 120) expect(Math.abs(at(time + 1 / 120) - at(time))).toBeLessThan(0.2);
    });

    it('holds a verse over a breath and lets it go before a silence', () => {
        expect(verseOpacity(line('a'), line('b', 15, 18), 14.9)).toBe(1);
        expect(verseOpacity(line('a'), line('b', 30, 33), 14.5)).toBe(1);
        expect(verseOpacity(line('a'), line('b', 30, 33), 16)).toBe(0);
        expect(verseOpacity(line('a'), undefined, 20)).toBe(0);
    });
});

describe('layout', () => {
    const parts = { swatches: true, songSheet: true, caption: true, minFont: 11 };

    it.each([[1920, 1080], [1280, 720], [2560, 1080], [1024, 768], [640, 400], [430, 932], [1080, 1920], [900, 900]])(
        'keeps the parts apart at %i x %i', (width, height) => {
            const { swatch, title, verse, caption, list, tall, footer } = sheetLayout(width, height, parts);
            expect(title.width).toBeGreaterThan(80);
            expect(title.x + title.width).toBeLessThanOrEqual(width);
            expect(verse.y).toBeGreaterThan(swatch!.y + swatch!.size);
            expect(verse.height).toBeGreaterThan(60);
            expect(verse.y + verse.height).toBeLessThanOrEqual(height - caption!.bottom - caption!.height + 0.01);
            expect(list!.y + list!.height).toBeLessThanOrEqual(footer);
            expect(list!.font).toBeGreaterThanOrEqual(11);
            if (tall) expect(list!.y).toBeGreaterThanOrEqual(height - caption!.bottom);
            else expect(list!.x).toBeGreaterThan(Math.max(title.x + title.width, verse.x + verse.width));
        },
    );

    it.each([[1440, 900], [1100, 700], [430, 932], [900, 950]])('keeps the caption off the bar and the verse at %i x %i', (width, height) => {
        const { caption, verse } = sheetLayout(width, height, { ...parts, songSheet: false, captionPair: true, captionScale: 1.4, captionFloor: 120 });
        expect(caption!.bottom).toBeGreaterThanOrEqual(120);
        expect(height - caption!.bottom - caption!.height).toBeGreaterThan(verse.y + verse.height);
        expect(caption!.height).toBeGreaterThanOrEqual(1.35 * (2 * caption!.font + caption!.minor));
    });

    it('puts the caption under a bar that is lifted high', () => {
        const { caption } = sheetLayout(1920, 1080, { ...parts, captionFloor: 480 });
        expect(caption!.bottom + caption!.height).toBeLessThanOrEqual(480 - 88);
    });

    it('gives the room of a part that is off to the rest', () => {
        const all = sheetLayout(1920, 1080, parts);
        const bare = sheetLayout(1920, 1080, { swatches: false, songSheet: false, caption: false });
        expect(bare.verse.width).toBeGreaterThan(all.verse.width);
        expect(bare.verse.height).toBeGreaterThan(all.verse.height);
        expect(bare.title.x).toBe(bare.pad);
    });

    it('sets a verse as large as its box allows, never breaking a word', () => {
        const box = { width: 1000, height: 400, font: 150 };
        expect(fitVerse([{ width: 2, spaced: false }], box)).toEqual({ size: 150, rows: [0] });
        expect(fitVerse([{ width: 20, spaced: false }], box).size).toBeCloseTo(50);
        const words = Array.from({ length: 30 }, () => ({ width: 2.4, spaced: true }));
        const { size, rows } = fitVerse(words, box);
        expect(rows.length * size * VERSE_LEADING).toBeLessThanOrEqual(400);
        rows.forEach((from, i) => {
            const row = words.slice(from, rows[i + 1]);
            const em = row.reduce((sum, word, k) => sum + word.width + (k ? wordGap(word) : 0), 0);
            expect(em * size).toBeLessThanOrEqual(1000.01);
        });
    });

    it('scrolls the song sheet only between its ends', () => {
        expect(sheetScroll(-1, 60, 30)).toBe(0);
        expect(sheetScroll(5, 60, 30)).toBe(0);
        expect(sheetScroll(40, 60, 30)).toBe(28);
        expect(sheetScroll(59, 60, 30)).toBe(30);
        expect(sheetScroll(5, 8, 30)).toBe(0);
    });
});

describe('paletteColors', () => {
    it.each([['day', theme({})], ['night', theme({ backgroundColor: '#0c1514', primaryColor: '#e1ebec', accentColor: '#3a2018', secondaryColor: '#99b2ac' })]])(
        'keeps every text colour readable on its block on the %s paper', (_name, held) => {
            for (const themeColorMix of [0, 0.4, 1]) {
                const { paper, ink, turns, readable } = paletteColors(held, { transparent: false, themeColorMix });
                expect(getContrastRatio(ink, paper)).toBeGreaterThanOrEqual(7);
                for (const color of [...turns, readable('#8a8a8a'), readable('#f4b942'), readable('#7ab8ff')]) {
                    expect(getContrastRatio(color, mixHexColors(paper, color, BLOCK_TINT.verse))).toBeGreaterThanOrEqual(3.2);
                }
            }
        },
    );

    it('is the theme\'s own background at full mix, and shows the theme\'s colours unmoved in the swatches', () => {
        const held = theme({});
        const colors = paletteColors(held, { transparent: false, themeColorMix: 1 });
        expect(colors.paper).toBe('#ebf0e9');
        expect(colors.swatches.map(swatch => swatch.hex)).toEqual(['#EBF0E9', '#1C2D2D', '#BA3937', '#51635F']);
    });
});

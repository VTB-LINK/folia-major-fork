// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FolderAutoMatchEditor } from '@/components/local-library-entity/FolderAutoMatchEditor';
import type { LocalSong } from '@/types';

// test/unit/localSongEdit/folderAutoMatchSettingsLink.test.ts
// FolderAutoMatchEditor hides its jump link to the desktop-only localLibraryOnlineFill settings anchor on the web.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('react-i18next', () => ({
    useTranslation: () => ({
        t: (key: string) => key,
        i18n: { language: 'en' },
    }),
    initReactI18next: { type: '3rdParty', init: () => undefined },
}));

vi.mock('@/hooks/useCrossSourceParticipants', () => ({
    useCrossSourceParticipants: () => ({ ready: [], skipped: [], routes: {} }),
}));

vi.mock('@/components/local-library-entity/FolderSongPicker', () => ({
    FolderSongPicker: () => null,
}));

const songs = [{ id: 'song-1', title: 'Track 1' }] as LocalSong[];

let root: Root | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
    act(() => root?.unmount());
    host?.remove();
    root = null;
    host = null;
    delete (window as unknown as { electron?: unknown }).electron;
});

const renderEditor = (onOpenLocalLibrarySettings = vi.fn()) => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    act(() => {
        root!.render(React.createElement(FolderAutoMatchEditor, {
            songs,
            assignments: [],
            isDaylight: false,
            onManualMatch: vi.fn(),
            onChanged: vi.fn(async () => undefined),
            onOpenLocalLibrarySettings,
        }));
    });
    return { host, onOpenLocalLibrarySettings };
};

describe('FolderAutoMatchEditor settings anchor link', () => {
    it('hides the open-settings jump button on the web when auto match is blocked', () => {
        const { host: container } = renderEditor();

        expect(container.textContent).toContain('localLibrarySettings.folderMatch.noSource');
        const settingsButton = [...container.querySelectorAll('button')]
            .find(button => button.textContent?.trim() === 'localLibrarySettings.folderMatch.openSettings');
        expect(settingsButton).toBeUndefined();
    });

    it('renders and invokes the open-settings jump button on the desktop', () => {
        (window as unknown as { electron?: unknown }).electron = {};
        const { host: container, onOpenLocalLibrarySettings } = renderEditor();

        const settingsButton = [...container.querySelectorAll('button')]
            .find(button => button.textContent?.trim() === 'localLibrarySettings.folderMatch.openSettings');
        expect(settingsButton).toBeDefined();

        act(() => {
            settingsButton?.click();
        });
        expect(onOpenLocalLibrarySettings).toHaveBeenCalledOnce();
    });
});

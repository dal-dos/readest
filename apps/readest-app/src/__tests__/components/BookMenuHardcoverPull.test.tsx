import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DEFAULT_SYSTEM_SETTINGS } from '@/services/constants';
import { useBookDataStore } from '@/store/bookDataStore';
import { useReaderStore } from '@/store/readerStore';
import { useSettingsStore } from '@/store/settingsStore';
import { useSidebarStore } from '@/store/sidebarStore';
import { eventDispatcher } from '@/utils/event';
import { Book } from '@/types/book';

vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));
vi.mock('@/hooks/useTranslation', () => ({ useTranslation: () => (key: string) => key }));
vi.mock('@/app/reader/hooks/useBooksManager', () => ({
  default: () => ({ openParallelView: vi.fn() }),
}));

import BookMenu from '@/app/reader/components/sidebar/BookMenu';

const book = { hash: 'book1', title: 'Book', author: 'Author', progress: [1, 10] } as Book;

beforeEach(() => {
  (useSettingsStore.setState as unknown as (state: unknown) => void)({
    settings: {
      ...DEFAULT_SYSTEM_SETTINGS,
      hardcover: { ...DEFAULT_SYSTEM_SETTINGS.hardcover, enabled: true },
    },
  });
  (useReaderStore.setState as unknown as (state: unknown) => void)({
    bookKeys: ['book1'],
    viewStates: { book1: { viewSettings: {} } },
  });
  (useBookDataStore.setState as unknown as (state: unknown) => void)({
    booksData: {
      book1: { id: 'book1', book, file: null, config: { progress: [42, 317] }, bookDoc: {} },
    },
  });
  useSidebarStore.setState({ sideBarBookKey: 'book1' });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('BookMenu Hardcover Sync', () => {
  it('offers Pull Progress under Hardcover Sync, dispatches hardcover-pull-progress, and closes the menu', () => {
    const dispatch = vi.spyOn(eventDispatcher, 'dispatch');
    const setIsDropdownOpen = vi.fn();
    render(<BookMenu setIsDropdownOpen={setIsDropdownOpen} />);

    const hardcoverSection = screen.getByText('Hardcover Sync').closest('details')!;
    const pullItem = within(hardcoverSection).getByRole('menuitem', { name: 'Pull Progress' });
    fireEvent.click(pullItem);

    expect(dispatch).toHaveBeenCalledWith('hardcover-pull-progress', { bookKey: 'book1' });
    expect(setIsDropdownOpen).toHaveBeenCalledWith(false);
  });
});

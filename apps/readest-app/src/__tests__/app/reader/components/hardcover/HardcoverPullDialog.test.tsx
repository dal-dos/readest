// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import HardcoverPullDialog from '@/app/reader/components/hardcover/HardcoverPullDialog';
import type { HardcoverPullPrompt } from '@/app/reader/hooks/useHardcoverSync';

vi.mock('@/components/ModalPortal', () => ({
  default: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/components/Dialog', () => ({
  default: ({
    title,
    children,
    onClose,
  }: {
    title: string;
    children: ReactNode;
    onClose: () => void;
  }) => (
    <div role='dialog' aria-label={title}>
      <button type='button' onClick={onClose}>
        Close
      </button>
      {children}
    </div>
  ),
}));

vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (value: string) => value,
}));

const prompt: HardcoverPullPrompt = {
  bookTitle: 'Project Hail Mary',
  localPreview: 'Chapter 4 (32.00%)',
  remotePreview: 'Page 144 of 300 (48.00%)',
  remote: {
    fraction: 0.48,
    unit: 'pages',
    current: 144,
    total: 300,
    link: { bookId: 202, title: 'Project Hail Mary' },
  },
  isFixedLayout: false,
};

describe('HardcoverPullDialog', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders nothing when there is no prompt', () => {
    const { container } = render(
      <HardcoverPullDialog prompt={null} onConfirm={vi.fn()} onCancel={vi.fn()} />,
    );
    expect(container.innerHTML).toBe('');
  });

  it('shows local and Hardcover progress and invokes the matching callback', () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(<HardcoverPullDialog prompt={prompt} onConfirm={onConfirm} onCancel={onCancel} />);

    expect(screen.getByRole('dialog', { name: 'Pull Progress' })).toBeTruthy();
    expect(screen.getByText('Jump to your reading progress from Hardcover?')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /This device.*Chapter 4 \(32\.00%\)/ }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Hardcover.*Page 144 of 300 \(48\.00%\)/ }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

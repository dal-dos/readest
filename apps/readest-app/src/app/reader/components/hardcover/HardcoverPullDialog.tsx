import clsx from 'clsx';
import React from 'react';
import Dialog from '@/components/Dialog';
import ModalPortal from '@/components/ModalPortal';
import { SectionTitle } from '@/components/settings/primitives';
import { useTranslation } from '@/hooks/useTranslation';
import type { HardcoverPullPrompt } from '../../hooks/useHardcoverSync';

interface HardcoverPullDialogProps {
  prompt: HardcoverPullPrompt | null;
  onConfirm: () => void;
  onCancel: () => void;
}

const HardcoverPullDialog: React.FC<HardcoverPullDialogProps> = ({
  prompt,
  onConfirm,
  onCancel,
}) => {
  const _ = useTranslation();

  if (!prompt) return null;

  return (
    <ModalPortal showOverlay={false}>
      <Dialog isOpen={true} onClose={onCancel} title={_('Pull Progress')}>
        <p className='text-base-content/70 mb-5 mt-1 px-1 text-center text-sm leading-relaxed'>
          {_('Jump to your reading progress from Hardcover?')}
        </p>
        <div className='flex flex-col gap-2.5'>
          <button
            type='button'
            onClick={onCancel}
            className={clsx(
              'eink-bordered group',
              'flex w-full items-start gap-3 rounded-xl text-start',
              'border-base-200 bg-base-100 border px-4 py-3.5',
              'transition-colors duration-150',
              'hover:border-base-300 hover:bg-base-200/60',
              'active:bg-base-200/80',
              'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
            )}
          >
            <div className='flex min-w-0 flex-1 flex-col gap-1'>
              <SectionTitle as='span' className='text-base-content/55! ps-0!'>
                {_('This device')}
              </SectionTitle>
              <span
                dir='auto'
                className='-me-5 line-clamp-2 pe-5 text-sm font-medium leading-snug [text-align:-webkit-match-parent] [text-align:match-parent]'
              >
                {prompt.localPreview}
              </span>
            </div>
          </button>
          <button
            type='button'
            onClick={onConfirm}
            className={clsx(
              'btn btn-contrast group',
              'h-auto min-h-0 w-full justify-start gap-3',
              'rounded-xl border-0 px-4 py-3.5 text-start font-normal normal-case',
              'focus-visible:ring-base-content/15 focus-visible:outline-hidden focus-visible:ring-2',
            )}
          >
            <div className='flex min-w-0 flex-1 flex-col items-start gap-1'>
              <SectionTitle as='span' className='ps-0! text-current! opacity-75'>
                {_('Hardcover')}
              </SectionTitle>
              <span
                dir='auto'
                className='-me-5 line-clamp-2 pe-5 text-sm font-medium leading-snug [text-align:-webkit-match-parent] [text-align:match-parent]'
              >
                {prompt.remotePreview}
              </span>
            </div>
          </button>
        </div>
      </Dialog>
    </ModalPortal>
  );
};

export default HardcoverPullDialog;

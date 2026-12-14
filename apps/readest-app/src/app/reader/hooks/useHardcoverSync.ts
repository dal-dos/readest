import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useEnv } from '@/context/EnvContext';
import { useSettingsStore } from '@/store/settingsStore';
import { useBookDataStore, useBookConfig } from '@/store/bookDataStore';
import { useHardcoverSyncStore } from '@/store/hardcoverSyncStore';
import { useReaderStore } from '@/store/readerStore';
import { getBookProgress, useBookProgress } from '@/store/readerProgressStore';
import { useTranslation } from '@/hooks/useTranslation';
import { eventDispatcher } from '@/utils/event';
import { debounce } from '@/utils/debounce';
import {
  HardcoverClient,
  HardcoverSyncMapStore,
  HardcoverAuthError,
  HardcoverUnmatchedError,
  isHardcoverConnected,
  createHardcoverTokenStore,
  type HardcoverRemoteProgress,
} from '@/services/hardcover';
import { recordFlow } from '@/services/sync/dataFlow/log';
import type { FlowKind } from '@/services/sync/dataFlow/types';
import { BookNote, FIXED_LAYOUT_FORMATS, HardcoverBookLink } from '@/types/book';
import {
  formatProgressPercentage,
  getLocalProgressPreview,
  getProgressPercentage,
} from './kosyncPreview';

// The "currently reading" status + reading-session progress Hardcover tracks
// doesn't need second-by-second accuracy, so the auto-sync debounce is coarse.
const HARDCOVER_SYNC_DEBOUNCE_MS = 10000;
const PULL_PROGRESS_DIFF_THRESHOLD = 0.0001;

const recordPush = (bookTitle: string, kind: FlowKind, count: number, error?: string) =>
  recordFlow({ connector: 'hardcover', direction: 'push', kind, bookTitle, count, error });

const recordPull = (bookTitle: string, count: number, error?: string) =>
  recordFlow({
    connector: 'hardcover',
    direction: 'pull',
    kind: 'progress',
    bookTitle,
    count,
    error,
  });

export interface HardcoverPullPrompt {
  bookTitle: string;
  localPreview: string;
  remotePreview: string;
  remote: HardcoverRemoteProgress;
  isFixedLayout: boolean;
}

// Notes pushes of one book run one at a time, across the Parallel Read panes
// showing it: overlapping ones would each see the other's inserts as missing
// and duplicate journal entries.
const notesQueues = new Map<string, Promise<void>>();

interface PushOptions {
  // Auto-sync runs silently (errors → console only) so we don't toast on every
  // page turn; manual menu actions stay loud.
  silent?: boolean;
}

export const useHardcoverSync = (bookKey: string) => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const getConfig = useBookDataStore((s) => s.getConfig);
  const getBookData = useBookDataStore((s) => s.getBookData);
  const setConfig = useBookDataStore((s) => s.setConfig);
  const saveConfig = useBookDataStore((s) => s.saveConfig);
  const getView = useReaderStore((s) => s.getView);
  // Reactive page-turn signal — drives the auto-push effect below. The host
  // (Annotator) already subscribes to this, so it adds no extra renders.
  const progress = useBookProgress(bookKey);
  const [pullPrompt, setPullPrompt] = useState<HardcoverPullPrompt | null>(null);
  const pullPromptRef = useRef<HardcoverPullPrompt | null>(null);
  pullPromptRef.current = pullPrompt;
  const pullSeqRef = useRef(0);
  // Suppresses the single auto-push that would otherwise fire when jumping to
  // a pulled Hardcover position triggers a relocate event.
  const skipNextAutoPushRef = useRef(false);

  const updateLastSyncedAt = useCallback(
    async (timestamp: number) => {
      const { settings, setSettings, saveSettings } = useSettingsStore.getState();
      const newSettings = {
        ...settings,
        hardcover: { ...settings.hardcover, lastSyncedAt: timestamp },
      };
      setSettings(newSettings);
      await saveSettings(envConfig, newSettings);
    },
    [envConfig],
  );

  // One client (and map store) per book, so progress and notes pushes share
  // the cached user id and note mappings; rebuilt when the token changes.
  const clientRef = useRef<{ token: string; client: HardcoverClient } | null>(null);

  const getClient = useCallback(async () => {
    const { settings } = useSettingsStore.getState();
    const hardcover = settings.hardcover;
    if (!hardcover?.enabled || !isHardcoverConnected(hardcover)) {
      return null;
    }
    const token = hardcover.oauth?.accessToken ?? hardcover.accessToken;
    const appService = await envConfig.getAppService();
    if (clientRef.current?.token !== token) {
      const mapStore = new HardcoverSyncMapStore(appService);
      const tokenStore = createHardcoverTokenStore(envConfig);
      clientRef.current = { token, client: new HardcoverClient(hardcover, mapStore, tokenStore) };
    }
    return clientRef.current.client;
  }, [envConfig]);

  // Remember which Hardcover book a sync resolved to (#5846): the book menu
  // shows it, later syncs skip the title search, and a wrong match becomes
  // visible and fixable from "Link Book". Only ever fills in a missing link:
  // a push runs for seconds (Hardcover throttles hard), and a link the user
  // picked in the meantime must not be overwritten by the stale match.
  const rememberLink = useCallback(
    async (link: HardcoverBookLink) => {
      const config = getConfig(bookKey);
      if (!config || config.hardcover) return;
      const { settings } = useSettingsStore.getState();
      await saveConfig(envConfig, bookKey, { ...config, hardcover: link }, settings);
      setConfig(bookKey, { hardcover: link });
    },
    [bookKey, envConfig, getConfig, saveConfig, setConfig],
  );

  const pushNotes = useCallback(
    async (options?: PushOptions) => {
      const bookId = bookKey.split('-')[0]!;
      const previous = notesQueues.get(bookId) ?? Promise.resolve();
      let release = () => {};
      const current = new Promise<void>((resolve) => (release = resolve));
      notesQueues.set(bookId, current);
      await previous;
      try {
        const silent = options?.silent ?? false;
        const config = getConfig(bookKey);
        const book = getBookData(bookKey)?.book;
        if (!config || !book) return;

        const eligibleNotes = (config.booknotes ?? []).filter(
          (note: BookNote) =>
            (note.type === 'annotation' || note.type === 'excerpt') && !note.deletedAt,
        );

        if (eligibleNotes.length === 0) {
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              message: _('No annotations or excerpts to sync for this book.'),
              type: 'info',
            });
          }
          return;
        }

        const client = await getClient();
        if (!client) {
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              message: _('Configure Hardcover in Settings first.'),
              type: 'info',
            });
          }
          return;
        }

        const { begin, end } = useHardcoverSyncStore.getState();
        let failure: string | null = null;
        begin(bookKey);
        try {
          const result = await client.syncBookNotes(book, config);
          recordPush(book.title, 'notes', result.inserted + result.updated);
          await rememberLink(result.link);
          await updateLastSyncedAt(Date.now());
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              message:
                result.inserted === 0 && result.updated === 0
                  ? _('No new Hardcover note changes to sync.')
                  : _(
                      'Hardcover synced: {{inserted}} new, {{updated}} updated, {{skipped}} unchanged',
                      {
                        inserted: result.inserted,
                        updated: result.updated,
                        skipped: result.skipped,
                      },
                    ),
              type: result.inserted === 0 && result.updated === 0 ? 'info' : 'success',
            });
          }
        } catch (error) {
          console.error('Hardcover notes sync failed:', error);
          const message = error instanceof Error ? error.message : String(error);
          // A book Hardcover cannot sync is not a broken sync.
          if (!(error instanceof HardcoverUnmatchedError)) {
            failure = message;
            recordPush(book.title, 'notes', 0, message);
          }
          if (!silent) {
            eventDispatcher.dispatch('toast', {
              message:
                error instanceof HardcoverAuthError
                  ? _('Authentication failed. Reconnect in Settings.')
                  : _('Hardcover notes sync failed: {{error}}', { error: message }),
              type: 'error',
            });
          }
        } finally {
          end(bookKey, failure);
        }
      } finally {
        release();
        if (notesQueues.get(bookId) === current) notesQueues.delete(bookId);
      }
    },
    [_, bookKey, getBookData, getClient, getConfig, rememberLink, updateLastSyncedAt],
  );

  const pushProgress = useCallback(
    async (options?: PushOptions) => {
      const silent = options?.silent ?? false;
      const config = getConfig(bookKey);
      const book = getBookData(bookKey)?.book;
      if (!config || !book) return;

      const client = await getClient();
      if (!client) {
        if (!silent) {
          eventDispatcher.dispatch('toast', {
            message: _('Configure Hardcover in Settings first.'),
            type: 'info',
          });
        }
        return;
      }

      const { begin, end } = useHardcoverSyncStore.getState();
      let failure: string | null = null;
      begin(bookKey);
      try {
        const link = await client.pushProgress(book, config);
        recordPush(book.title, 'progress', 1);
        await rememberLink(link);
        await updateLastSyncedAt(Date.now());
        if (!silent) {
          eventDispatcher.dispatch('toast', {
            message: _('Reading progress synced to Hardcover'),
            type: 'success',
          });
        }
      } catch (error) {
        console.error('Hardcover progress sync failed:', error);
        const message = error instanceof Error ? error.message : String(error);
        // A book Hardcover cannot sync is not a broken sync.
        if (!(error instanceof HardcoverUnmatchedError)) {
          failure = message;
          recordPush(book.title, 'progress', 0, message);
        }
        if (!silent) {
          eventDispatcher.dispatch('toast', {
            message:
              error instanceof HardcoverAuthError
                ? _('Authentication failed. Reconnect in Settings.')
                : _('Hardcover progress sync failed: {{error}}', { error: message }),
            type: 'error',
          });
        }
      } finally {
        end(bookKey, failure);
      }
    },
    [_, bookKey, getBookData, getClient, getConfig, rememberLink, updateLastSyncedAt],
  );

  const pullProgress = useCallback(async () => {
    const config = getConfig(bookKey);
    const bookData = getBookData(bookKey);
    const book = bookData?.book;
    if (!config || !book) return;

    const client = await getClient();
    if (!client) {
      eventDispatcher.dispatch('toast', {
        message: _('Configure Hardcover in Settings first.'),
        type: 'info',
      });
      return;
    }

    const seq = ++pullSeqRef.current;
    const { begin, end } = useHardcoverSyncStore.getState();
    let failure: string | null = null;
    begin(bookKey);
    try {
      const remote = await client.pullProgress(book, config);
      if (seq !== pullSeqRef.current) return;

      if (!remote) {
        recordPull(book.title, 0);
        eventDispatcher.dispatch('toast', {
          message: _('No reading progress found on Hardcover.'),
          type: 'info',
        });
        return;
      }

      await rememberLink(remote.link);
      if (seq !== pullSeqRef.current) return;

      const readerProgress = getBookProgress(bookKey);
      const isFixedLayout = Boolean(
        bookData.isFixedLayout || FIXED_LAYOUT_FORMATS.has(book.format),
      );
      const localPageInfo = isFixedLayout ? readerProgress?.section : readerProgress?.pageinfo;
      const localFraction =
        localPageInfo && localPageInfo.total > 0
          ? getProgressPercentage(localPageInfo)
          : config.progress?.[1] && config.progress[1] > 0
            ? Math.min(Math.max((config.progress[0] ?? 0) / config.progress[1], 0), 1)
            : 0;
      const localTotalPages = readerProgress?.section?.total ?? config.progress?.[1] ?? 0;
      const isSamePosition =
        isFixedLayout && localTotalPages > 0 && readerProgress?.section
          ? Math.min(
              localTotalPages,
              Math.max(1, Math.round(remote.fraction * localTotalPages)),
            ) ===
            readerProgress.section.current + 1
          : Math.abs(localFraction - remote.fraction) <= PULL_PROGRESS_DIFF_THRESHOLD;

      if (isSamePosition) {
        recordPull(book.title, 0);
        eventDispatcher.dispatch('toast', {
          message: _('Reading progress is already up to date.'),
          type: 'info',
        });
        return;
      }

      const localPreview = readerProgress
        ? getLocalProgressPreview(readerProgress, isFixedLayout, _)
        : _('Current position');
      const remotePreview =
        remote.unit === 'pages'
          ? _('Page {{page}} of {{total}} ({{percentage}}%)', {
              page: remote.current,
              total: remote.total,
              percentage: formatProgressPercentage(remote.fraction),
            })
          : _('Approximately {{percentage}}%', {
              percentage: formatProgressPercentage(remote.fraction),
            });

      setPullPrompt({
        bookTitle: book.title,
        localPreview,
        remotePreview,
        remote,
        isFixedLayout,
      });
    } catch (error) {
      if (seq !== pullSeqRef.current) return;
      console.error('Hardcover progress pull failed:', error);
      const message = error instanceof Error ? error.message : String(error);
      // A book Hardcover cannot sync is not a broken sync.
      if (!(error instanceof HardcoverUnmatchedError)) {
        failure = message;
        recordPull(book.title, 0, message);
      }
      eventDispatcher.dispatch('toast', {
        message:
          error instanceof HardcoverAuthError
            ? _('Authentication failed. Reconnect in Settings.')
            : _('Hardcover progress sync failed: {{error}}', { error: message }),
        type: 'error',
      });
    } finally {
      end(bookKey, failure);
    }
  }, [_, bookKey, getBookData, getClient, getConfig, rememberLink]);

  // Debounced, silent auto-pushers. Settings are read at call time so a freshly
  // toggled Auto Sync (or a disconnect) takes effect without rebuilding these.
  const debouncedAutoPushProgress = useMemo(
    () =>
      debounce(() => {
        const { settings } = useSettingsStore.getState();
        if (!settings.hardcover?.enabled || settings.hardcover?.autoSync !== true) return;
        pushProgress({ silent: true });
      }, HARDCOVER_SYNC_DEBOUNCE_MS),
    [pushProgress],
  );

  const confirmPull = useCallback(() => {
    const prompt = pullPromptRef.current;
    if (!prompt) return;
    pullPromptRef.current = null;
    setPullPrompt(null);

    const view = getView(bookKey);
    if (!view) return;

    debouncedAutoPushProgress.cancel();
    skipNextAutoPushRef.current = true;

    if (prompt.isFixedLayout) {
      const totalPages =
        getBookProgress(bookKey)?.section?.total ?? getConfig(bookKey)?.progress?.[1] ?? 0;
      if (totalPages > 0) {
        const targetPage = Math.min(
          totalPages,
          Math.max(1, Math.round(prompt.remote.fraction * totalPages)),
        );
        view.select(targetPage - 1);
      } else {
        view.goToFraction(prompt.remote.fraction);
      }
    } else {
      view.goToFraction(prompt.remote.fraction);
    }

    recordPull(prompt.bookTitle, 1);
    void updateLastSyncedAt(Date.now());
    eventDispatcher.dispatch('toast', {
      message: _('Reading progress synced from Hardcover'),
      type: 'success',
    });
  }, [_, bookKey, debouncedAutoPushProgress, getConfig, getView, updateLastSyncedAt]);

  const dismissPull = useCallback(() => {
    pullPromptRef.current = null;
    setPullPrompt(null);
  }, []);

  const debouncedAutoPushNotes = useMemo(
    () =>
      debounce(() => {
        const { settings } = useSettingsStore.getState();
        if (!settings.hardcover?.enabled || settings.hardcover?.autoSync !== true) return;
        pushNotes({ silent: true });
      }, HARDCOVER_SYNC_DEBOUNCE_MS),
    [pushNotes],
  );

  // Manual "Push Progress" / "Pull Progress" / "Push Notes" from BookMenu —
  // force a sync now, with toasts, regardless of the Auto Sync toggle.
  useEffect(() => {
    const handlePushNotes = async (event: CustomEvent) => {
      if (event.detail.bookKey !== bookKey) return;
      await pushNotes({ silent: event.detail.silent });
    };

    const handlePushProgress = async (event: CustomEvent) => {
      if (event.detail.bookKey !== bookKey) return;
      await pushProgress({ silent: event.detail.silent });
    };

    const handlePullProgress = async (event: CustomEvent) => {
      if (event.detail.bookKey !== bookKey) return;
      await pullProgress();
    };

    eventDispatcher.on('hardcover-push-notes', handlePushNotes);
    eventDispatcher.on('hardcover-push-progress', handlePushProgress);
    eventDispatcher.on('hardcover-pull-progress', handlePullProgress);

    return () => {
      eventDispatcher.off('hardcover-push-notes', handlePushNotes);
      eventDispatcher.off('hardcover-push-progress', handlePushProgress);
      eventDispatcher.off('hardcover-pull-progress', handlePullProgress);
    };
  }, [bookKey, pullProgress, pushNotes, pushProgress]);

  // Flush any pending auto-push when the book closes (ReaderContent dispatches
  // 'flush-hardcover-sync' before teardown) so a quick close doesn't drop it.
  useEffect(() => {
    const handleFlush = (event: CustomEvent) => {
      if (event.detail.bookKey !== bookKey) return;
      debouncedAutoPushProgress.flush();
      debouncedAutoPushNotes.flush();
    };
    eventDispatcher.on('flush-hardcover-sync', handleFlush);
    return () => {
      eventDispatcher.off('flush-hardcover-sync', handleFlush);
    };
  }, [bookKey, debouncedAutoPushProgress, debouncedAutoPushNotes]);

  // Cancel pending auto-pushes and invalidate in-flight pulls on unmount.
  useEffect(() => {
    return () => {
      pullSeqRef.current += 1;
      debouncedAutoPushProgress.cancel();
      debouncedAutoPushNotes.cancel();
    };
  }, [debouncedAutoPushProgress, debouncedAutoPushNotes]);

  // Auto-push progress on page turns.
  useEffect(() => {
    if (skipNextAutoPushRef.current) {
      skipNextAutoPushRef.current = false;
      debouncedAutoPushProgress.cancel();
      return;
    }
    debouncedAutoPushProgress();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [progress?.location]);

  // Auto-push notes when annotations/excerpts change.
  const config = useBookConfig(bookKey);
  useEffect(() => {
    debouncedAutoPushNotes();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [config?.booknotes]);

  return { pushNotes, pushProgress, pullProgress, pullPrompt, confirmPull, dismissPull };
};

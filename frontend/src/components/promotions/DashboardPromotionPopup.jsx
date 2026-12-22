import { useCallback, useEffect, useRef, useState } from 'react';
import PromotionModal from './PromotionModal';
import { promotionService } from '../../services/promotionService';
import {
  getVisitId,
  nextPollDelay,
  otherDialogOpen,
  showDeadline,
  HOLD_CHECK_MS,
  POLL_MIN_GAP_MS,
} from '../../utils/promotionPopup';
import { preloadPoster } from '../../utils/promotionPoster';

const pageVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';
const clockNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

// When this tab last asked. Shared by every place the popup is mounted (the main layout and the Customer Selection
// screen, never both at once), so moving between them never asks twice within POLL_MIN_GAP_MS.
let lastAskedAt = -Infinity;

/**
 * The advertisement popup, on every page of the app: it lives in the main layout and on the full-screen Customer
 * Selection screen (where the idle screen leads, so a shop that leaves VEDIXA open still gets live advertisements).
 *
 * Live delivery: it asks the server when the app opens and then about every 45 seconds while the tab is visible
 * (and at once when the tab becomes visible again), so a campaign started, or a scheduled time reached, while the
 * shop already has VEDIXA open arrives without signing in again or reloading. Checks stop while the tab is hidden
 * and while a popup is open or waiting.
 *
 * It tells the server whether the shop can be shown a popup now (`busy`: billing open, the unsaved-bill question,
 * a payment page; `hasUnsavedWork()`: typing not saved yet or an unsaved bill; or another dialog open). A busy shop
 * gets nothing and keeps its turn. The server decides everything else: 30 minutes between any two popups for the
 * shop, the campaign's times and daily limit, one tab at a time, never one the shop already saw or closed.
 *
 * The poster is loaded before the popup opens (up to 10 seconds), so it never opens half-empty or changes size.
 * If the shop became busy meanwhile, the popup waits until it is free again, but a scheduled advertisement whose
 * time window has closed is dropped, never shown late. Once open it stays until it is closed (5-second wait).
 */
export default function DashboardPromotionPopup({ busy = false, hasUnsavedWork = () => false }) {
  const [held, setHeld] = useState(null); // { ad, poster, deadline } received, waiting for the shop to be free
  const [shown, setShown] = useState(null);
  const inFlight = useRef(false);
  const [checkNo, setCheckNo] = useState(0); // each finished check schedules the next one

  const busyRef = useRef(busy);
  const unsavedRef = useRef(hasUnsavedWork);
  useEffect(() => {
    busyRef.current = busy;
    unsavedRef.current = hasUnsavedWork;
  }, [busy, hasUnsavedWork]);
  const canShowNow = useCallback(
    () => !busyRef.current && !unsavedRef.current() && !otherDialogOpen() && pageVisible(),
    []
  );

  const waiting = Boolean(held || shown);
  const waitingRef = useRef(waiting);
  useEffect(() => {
    waitingRef.current = waiting;
  }, [waiting]);

  const check = useCallback(async () => {
    // false: not asked now (the caller schedules the next check); true: asked (the next one is scheduled when it ends)
    if (inFlight.current || waitingRef.current || !pageVisible()) return false;
    if (clockNow() - lastAskedAt < POLL_MIN_GAP_MS) return false;
    inFlight.current = true;
    lastAskedAt = clockNow();
    try {
      const res = await promotionService.popup(getVisitId(), canShowNow());
      const ad = res?.data?.advertisement || res?.advertisement || null;
      if (!ad) return true;
      const deadline = showDeadline(ad, clockNow());
      const poster = ad.imageUrl ? await preloadPoster(ad.imageUrl) : null;
      waitingRef.current = true;
      setHeld({ ad, poster, deadline });
    } catch {
      // A failed check is simply tried again at the next one
    } finally {
      inFlight.current = false;
      setCheckNo((n) => n + 1);
    }
    return true;
  }, [canShowNow]);

  // First check when the app opens, then every 45 seconds (35 to 55) while the tab is visible and nothing is open
  useEffect(() => {
    if (waiting) return undefined;
    let timer = null;
    let stopped = false; // after clean-up no timer of this run may be booked again
    const schedule = (delay = nextPollDelay()) => {
      clearTimeout(timer);
      if (stopped) return;
      // A check that could not ask (too soon after the last one, another still running) books the next one itself
      timer = pageVisible() ? setTimeout(() => check().then((asked) => { if (!asked) schedule(); }), delay) : null;
    };
    const onVisibility = () => {
      schedule(pageVisible() ? 0 : undefined);
    };
    // First check at once (or as soon as the last one is 5 seconds old), then every 35-55 seconds
    schedule(checkNo === 0 ? Math.max(0, POLL_MIN_GAP_MS - (clockNow() - lastAskedAt)) : nextPollDelay());
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [checkNo, waiting, check]);

  // The shop just finished what kept it busy (closed billing, left the payment page): ask again soon
  const wasBusy = useRef(busy);
  useEffect(() => {
    const freed = wasBusy.current && !busy;
    wasBusy.current = busy;
    if (!freed) return undefined;
    // 1.5 s after, or as soon as the last check is 5 seconds old (a check made just before would make it skip)
    const t = setTimeout(check, Math.max(1500, POLL_MIN_GAP_MS - (clockNow() - lastAskedAt) + 50));
    return () => clearTimeout(t);
  }, [busy, check]);

  // A received advertisement opens as soon as the shop is free, unless its time window closed first
  useEffect(() => {
    if (!held || shown) return undefined;
    const attempt = () => {
      if (clockNow() >= held.deadline) {
        setHeld(null);
        return;
      }
      if (canShowNow()) {
        setShown(held);
        setHeld(null);
      }
    };
    attempt();
    const t = setInterval(attempt, HOLD_CHECK_MS);
    return () => clearInterval(t);
  }, [held, shown, canShowNow, busy]);

  if (!shown) return null;
  return (
    <PromotionModal
      key={`${shown.ad.id}:${shown.ad.occurrenceKey || ''}`}
      ad={shown.ad}
      poster={shown.poster}
      mode="popup"
      onClosed={() => {
        lastAskedAt = clockNow();
        setShown(null);
      }}
    />
  );
}

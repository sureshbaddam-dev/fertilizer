import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { X, ExternalLink, Tag, Building2, Package, Info } from 'lucide-react';
import { getImageUrl } from '../../utils/imageUtils';
import {
  closeGate,
  MEDIA_WAIT_MS,
  POPUP_CLOSE_DELAY_MS,
  nextFocusIndex,
  popupKeyAction,
  safeAdvertiserLink,
} from '../../utils/promotionPopup';
import { posterUrlForScreen } from '../../utils/promotionPoster';
import { promotionService } from '../../services/promotionService';

const clockNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());
const pageVisible = () => document.visibilityState === 'visible';

// Phones held sideways: the poster goes beside the text so both fit on the short screen
const LANDSCAPE_PHONE = '(orientation: landscape) and (max-height: 520px)';
const subscribeLandscape = (onChange) => {
  const m = window.matchMedia(LANDSCAPE_PHONE);
  m.addEventListener('change', onChange);
  return () => m.removeEventListener('change', onChange);
};
const isLandscapePhone = () => window.matchMedia(LANDSCAPE_PHONE).matches;

// Upright layouts: the poster is as large as it can be while the title and button still fit on screen
const POSTER_MAX_HEIGHT = 'min(70vh, calc(100dvh - 250px))';
const FOCUSABLE = 'button:not([disabled]), a[href], video[controls], [tabindex]:not([tabindex="-1"])';
const KEY_EVENTS = ['keydown', 'keyup', 'keypress'];

// Poster sizes already loaded in this tab, so reopening an advertisement shows it at its size straight away
const knownSizes = new Map();

/** What is on screen when the popup opens: the poster preloaded by the Dashboard, or nothing to wait for. */
const initialMedia = (ad, poster) => {
  if (ad.imageUrl) {
    if (poster?.status === 'loaded') return 'shown';
    if (poster?.status === 'failed') return 'failed';
    return 'loading';
  }
  return ad.videoUrl ? 'loading' : 'shown';
};

/**
 * One advertisement.
 * - mode "popup" (opened by the system on the Dashboard): for the first 5 seconds after the advertisement appears
 *   on screen it cannot be closed in any way: no Close button, Escape and clicks outside do nothing, and no page
 *   shortcut (F2 New Bill, "/" search, any other key) reaches the page behind. Then it can be closed; closing
 *   records a dismissal.
 * - mode "details" (opened by the shop from the Promotions section): can be closed at once.
 * The wait starts, and a view is recorded, only once the advertisement is actually on screen: the poster has
 * loaded (or could not be loaded, leaving the text), and the page is visible. If the poster has still not appeared
 * after 15 seconds the wait starts anyway, but nothing is recorded, so the advertisement can come back.
 * Keyboard focus stays inside the popup and the page behind cannot be used. Videos never play by themselves or
 * with sound.
 */
export default function PromotionModal({ ad, mode = 'popup', poster = null, onClosed }) {
  const isPopup = mode === 'popup';
  const landscape = useSyncExternalStore(subscribeLandscape, isLandscapePhone, () => false);
  const original = getImageUrl(ad.imageUrl);

  const [posterSrc, setPosterSrc] = useState(() => (ad.imageUrl ? poster?.src || posterUrlForScreen(ad.imageUrl) : ''));
  const [size, setSize] = useState(() => (poster?.status === 'loaded' && poster.width
    ? { w: poster.width, h: poster.height }
    : knownSizes.get(original) || null));
  // loading -> shown (on screen) | failed (the poster or video cannot be loaded; the text is still shown)
  const [media, setMedia] = useState(() => initialMedia(ad, poster));
  const [stalled, setStalled] = useState(false);
  // When the 5-second wait started (monotonic clock); re-rendering never restarts it
  const [readyAt, setReadyAt] = useState(() => (initialMedia(ad, poster) !== 'loading' && pageVisible() ? clockNow() : null));
  const [gate, setGate] = useState(() => (isPopup
    ? { canClose: false, secondsLeft: Math.ceil(POPUP_CLOSE_DELAY_MS / 1000) }
    : { canClose: true, secondsLeft: 0 }));
  const [showDetails, setShowDetails] = useState(false);

  const viewSent = useRef(false);
  const clickSent = useRef(false);
  const closing = useRef(false);
  const backdropRef = useRef(null);
  const dialogRef = useRef(null);
  const detailsRef = useRef(null);
  const via = isPopup ? 'POPUP' : 'PROMOTIONS';
  const canStart = media !== 'loading' || stalled;

  const startWait = () => {
    if (pageVisible()) setReadyAt((r) => r ?? clockNow());
  };
  const markOnScreen = (state) => {
    setMedia((m) => (m === 'loading' ? state : m));
    startWait();
  };

  const onPosterLoad = (e) => {
    const s = { w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight };
    if (s.w && s.h) {
      knownSizes.set(original, s);
      setSize((prev) => prev || s);
    }
    markOnScreen('shown');
  };
  // The resized copy failed: try the original once, then show the advertisement without its poster
  const onPosterError = () => {
    if (posterSrc !== original) setPosterSrc(original);
    else markOnScreen('failed');
  };
  // A video advertisement without a poster is on screen once its first frame is known
  const onVideoReady = () => { if (!ad.imageUrl) markOnScreen('shown'); };
  const onVideoError = () => { if (!ad.imageUrl) markOnScreen('failed'); };

  // A poster that never arrives must not keep the shop behind a popup that cannot be closed
  useEffect(() => {
    if (!isPopup || readyAt != null || stalled) return undefined;
    const t = setTimeout(() => {
      setStalled(true);
      if (pageVisible()) setReadyAt((r) => r ?? clockNow());
    }, MEDIA_WAIT_MS);
    return () => clearTimeout(t);
  }, [isPopup, readyAt, stalled]);

  // Opened in a background tab: the wait starts when the shop comes back to it
  useEffect(() => {
    if (!isPopup || readyAt != null || !canStart) return undefined;
    const onVisible = () => { if (pageVisible()) setReadyAt((r) => r ?? clockNow()); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [isPopup, readyAt, canStart]);

  useEffect(() => {
    if (!isPopup || readyAt == null || gate.canClose) return undefined;
    const tick = setInterval(() => {
      const next = closeGate(readyAt, clockNow());
      setGate((g) => (g.canClose === next.canClose && g.secondsLeft === next.secondsLeft ? g : next));
      if (next.canClose) clearInterval(tick);
    }, 200);
    return () => clearInterval(tick);
  }, [isPopup, readyAt, gate.canClose]);

  // Counted as seen only once the advertisement is actually on screen, on a visible page
  useEffect(() => {
    if (media === 'loading') return undefined;
    const send = () => {
      if (viewSent.current || !pageVisible()) return;
      viewSent.current = true;
      promotionService.view(ad.id, via, ad.occurrenceKey).catch(() => {});
    };
    send();
    document.addEventListener('visibilitychange', send);
    return () => document.removeEventListener('visibilitychange', send);
  }, [media, ad.id, ad.occurrenceKey, via]);

  const close = () => {
    if (!gate.canClose || closing.current) return;
    closing.current = true;
    // Only an advertisement that was on screen counts as closed; one whose poster never arrived can come back
    if (isPopup && viewSent.current) promotionService.dismiss(ad.id, ad.occurrenceKey).catch(() => {});
    onClosed?.();
  };

  const moveFocus = (backwards) => {
    const root = dialogRef.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll(FOCUSABLE)).filter((el) => el.getClientRects().length > 0);
    const i = nextFocusIndex(items.indexOf(document.activeElement), items.length, backwards);
    (i < 0 ? root : items[i]).focus();
  };

  // Every key is caught before the page sees it (capture phase on window, ahead of the page's own listeners)
  useEffect(() => {
    const onKey = (e) => {
      e.stopPropagation();
      if (e.type !== 'keydown') return;
      const action = popupKeyAction(e.key, gate.canClose);
      if (action === 'TRAP_FOCUS') {
        e.preventDefault();
        moveFocus(e.shiftKey);
      } else if (action === 'BLOCK') {
        e.preventDefault();
      } else if (action === 'CLOSE') {
        e.preventDefault();
        close();
      } else if (!dialogRef.current?.contains(e.target)) {
        dialogRef.current?.focus({ preventScroll: true });
      }
    };
    KEY_EVENTS.forEach((type) => window.addEventListener(type, onKey, true));
    return () => KEY_EVENTS.forEach((type) => window.removeEventListener(type, onKey, true));
  });

  // The page behind cannot be focused, clicked or read by screen readers while the popup is open
  useEffect(() => {
    const own = backdropRef.current;
    const madeInert = [];
    for (const el of Array.from(document.body.children)) {
      if (el === own || el.tagName === 'SCRIPT' || el.hasAttribute('inert')) continue;
      el.setAttribute('inert', '');
      madeInert.push(el);
    }
    const before = document.activeElement;
    dialogRef.current?.focus({ preventScroll: true });
    const keepFocusInside = (e) => {
      if (dialogRef.current && !dialogRef.current.contains(e.target)) dialogRef.current.focus({ preventScroll: true });
    };
    document.addEventListener('focusin', keepFocusInside);
    return () => {
      document.removeEventListener('focusin', keepFocusInside);
      madeInert.forEach((el) => el.removeAttribute('inert'));
      if (before instanceof HTMLElement && before.isConnected && before !== document.body) before.focus({ preventScroll: true });
    };
  }, []);

  // The details appear below the poster: bring them into view; focus stays in the popup
  useEffect(() => {
    if (!showDetails) return;
    detailsRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
    dialogRef.current?.focus({ preventScroll: true });
  }, [showDetails]);

  const openDetails = () => {
    setShowDetails(true);
    if (!clickSent.current) {
      clickSent.current = true;
      promotionService.click(ad.id, via, ad.occurrenceKey).catch(() => {});
    }
  };

  const link = safeAdvertiserLink(ad.detailsUrl);
  const hasMore = Boolean(ad.description || ad.offerDetails || ad.productName || link);
  const showPoster = Boolean(ad.imageUrl) && media !== 'failed' && Boolean(posterSrc);
  const posterLoading = showPoster && media === 'loading';
  const ratio = size ? `${size.w} / ${size.h}` : '1 / 1';
  const primaryAction = 'inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-xl bg-[#047857] px-4 py-2.5 text-sm font-bold text-white hover:bg-[#065f46] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#047857] focus-visible:ring-offset-2';

  const header = (
    <div className="flex min-h-[52px] shrink-0 items-center justify-between gap-3 border-b border-slate-100 py-1 pl-4 pr-1.5">
      <span className="inline-flex items-center gap-1.5 rounded-full bg-amber-50 px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide text-amber-800 ring-1 ring-amber-200">
        <Tag className="h-3 w-3" /> Sponsored
      </span>
      {gate.canClose ? (
        <button
          type="button"
          onClick={close}
          aria-label="Close advertisement"
          data-testid="promotion-close"
          className="inline-flex h-[44px] w-[44px] shrink-0 items-center justify-center rounded-xl text-slate-600 hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#047857]"
        >
          <X className="h-5 w-5" />
        </button>
      ) : (
        <span className="mr-1 rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-700" aria-live="polite" data-testid="promotion-wait">
          {readyAt == null ? 'Loading advertisement…' : `You can close this in ${gate.secondsLeft}s`}
        </span>
      )}
    </div>
  );

  const posterImage = showPoster && (
    <>
      {posterLoading && (
        <span className="absolute inset-0 flex animate-pulse items-center justify-center bg-slate-100 text-xs font-semibold text-slate-600" data-testid="promotion-poster-loading">
          Loading poster…
        </span>
      )}
      <img
        src={posterSrc}
        alt={ad.title}
        decoding="async"
        fetchPriority="high"
        onLoad={onPosterLoad}
        onError={onPosterError}
        data-testid="promotion-poster"
        className={`absolute inset-0 h-full w-full object-contain ${posterLoading ? 'opacity-0' : 'opacity-100'}`}
      />
    </>
  );

  const renderVideo = (className) => ad.videoUrl && (
    <video
      src={getImageUrl(ad.videoUrl)}
      controls
      muted
      playsInline
      preload="metadata"
      onLoadedMetadata={onVideoReady}
      onError={onVideoError}
      className={className}
    />
  );

  const offerEnd = new Date(ad.endAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short', year: 'numeric' });
  const text = (
    <div className="space-y-2 px-4 py-3">
      <h2 id="promotion-title" className="text-xl font-extrabold leading-snug text-slate-900">{ad.title}</h2>
      <p className="flex items-center gap-1.5 text-sm font-semibold text-slate-700">
        <Building2 className="h-4 w-4 shrink-0 text-slate-500" /> {ad.companyName}
      </p>
      {ad.offerDetails && !showDetails && <p className="text-sm font-bold text-emerald-700">{ad.offerDetails}</p>}
      {showDetails && (
        <div ref={detailsRef} className="space-y-2.5 rounded-xl bg-slate-50 p-3 text-sm text-slate-700" data-testid="promotion-details">
          {ad.productName && (
            <p className="flex items-center gap-1.5 font-semibold text-slate-800"><Package className="h-4 w-4 shrink-0 text-slate-500" /> {ad.productName}</p>
          )}
          {ad.offerDetails && <p className="font-bold text-emerald-700">{ad.offerDetails}</p>}
          {ad.description && <p className="whitespace-pre-line leading-relaxed">{ad.description}</p>}
          <p className="text-xs leading-snug text-slate-600">
            Offer valid till {offerEnd}. Offered by {ad.companyName}, not by VEDIXA.
          </p>
        </div>
      )}
    </div>
  );

  // The main action stays at the bottom of the popup, always visible: View Details, then the advertiser's page
  const footer = !showDetails
    ? hasMore && (
      <div className="shrink-0 border-t border-slate-100 px-4 py-3">
        <button type="button" onClick={openDetails} data-testid="promotion-view-details" className={primaryAction}>
          <Info className="h-4 w-4" /> View Details
        </button>
      </div>
    )
    : link && (
      <div className="shrink-0 border-t border-slate-100 px-4 py-3">
        <a href={link} target="_blank" rel="noopener noreferrer" data-testid="promotion-advertiser-link" className={primaryAction}>
          Open advertiser page <ExternalLink className="h-4 w-4" />
        </a>
      </div>
    );

  const dialogProps = {
    ref: dialogRef,
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': 'promotion-title',
    tabIndex: -1,
    'data-testid': 'promotion-dialog',
    'data-layout': landscape ? 'landscape' : 'portrait',
  };
  const hasMedia = showPoster || Boolean(ad.videoUrl);

  const dialog = landscape ? (
    <div
      {...dialogProps}
      className={`relative flex w-full max-w-[760px] flex-row overflow-hidden rounded-2xl bg-white shadow-2xl outline-none ${hasMedia ? 'h-[calc(100dvh-1rem)]' : 'max-h-[calc(100dvh-1rem)]'}`}
    >
      {showPoster ? (
        <div className={`relative h-full max-w-[50%] shrink-0 ${posterLoading ? 'w-1/2' : ''} bg-slate-50`} style={{ aspectRatio: ratio }}>
          {posterImage}
        </div>
      ) : ad.videoUrl ? (
        <div className="flex h-full w-1/2 shrink-0 items-center bg-slate-900">{renderVideo('h-full w-full object-contain')}</div>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col">
        {header}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          {text}
          {showPoster && ad.videoUrl && <div className="px-4 pb-3">{renderVideo('max-h-[60vh] w-full rounded-lg bg-slate-900')}</div>}
        </div>
        {footer}
      </div>
    </div>
  ) : (
    <div
      {...dialogProps}
      className="relative flex max-h-[calc(100dvh-2rem)] w-full max-w-lg flex-col overflow-hidden rounded-2xl bg-white shadow-2xl outline-none"
    >
      {header}
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
        {showPoster && (
          <div className={`relative w-full ${posterLoading ? 'bg-slate-100' : ''}`} style={{ aspectRatio: ratio, maxHeight: POSTER_MAX_HEIGHT }}>
            {posterImage}
          </div>
        )}
        {renderVideo('max-h-[45vh] w-full bg-slate-900')}
        {text}
      </div>
      {footer}
    </div>
  );

  // Rendered on <body> so no header or layout container can clip or restyle it
  return createPortal(
    <div
      ref={backdropRef}
      className={`fixed inset-0 z-[200] flex items-center justify-center bg-slate-900/70 ${landscape ? 'p-2' : 'p-4'}`}
      role="presentation"
      data-testid="promotion-backdrop"
      data-promotion-popup={isPopup ? '' : undefined}
      onMouseDown={(e) => { if (e.target === e.currentTarget) close(); }}
    >
      {dialog}
    </div>,
    document.body,
  );
}

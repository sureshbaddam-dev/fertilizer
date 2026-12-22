import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { customerService } from '../../services/customerService';
import { subscriptionService } from '../../services/subscriptionService';
import { useAuth } from '../../contexts/AuthContext';
import { useSettings } from '../../contexts/SettingsContext';
import { useInactivityTimeout } from '../../hooks/useInactivityTimeout';
import { useScreenWakeLock } from '../../hooks/useScreenWakeLock';
import { useT } from '../../i18n';
import SubscriptionRequiredModal from '../../components/common/SubscriptionRequiredModal';
import DashboardPromotionPopup from '../../components/promotions/DashboardPromotionPopup';
import {
  ACTION_ATTRIBUTE,
  DASHBOARD_PATH,
  billingNavigation,
  isEmptyAreaTarget,
  selectableCustomers,
  selectionColumnCount,
  selectionLayout,
} from '../../utils/customerSelection';
import './customerSelection.css';

const action = { [ACTION_ATTRIBUTE]: '' };

// The brand mark, the same file the browser tab and home-screen icon use
const BRAND_MARK_SRC = '/apple-touch-icon.png';

const subscribeToResize = (onChange) => {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
};
const useColumnCount = () =>
  useSyncExternalStore(subscribeToResize, () => selectionColumnCount(window.innerWidth), () => 4);

function Leaves({ className }) {
  return (
    <svg className={className} viewBox="0 0 35 20" preserveAspectRatio="none" aria-hidden="true">
      <path d="M16.5 19.5C10.5 19.8 4.2 16.6 1.2 9.6 7.9 8.4 14.7 11.4 16.5 19.5Z" fill="#9ccf45" />
      <path d="M18.5 19.5C17.6 10.9 23.6 3.2 33.8 1.2 34.4 11.2 27.8 18.9 18.5 19.5Z" fill="#bde95a" />
    </svg>
  );
}

function HouseIcon() {
  return (
    <svg viewBox="0 0 37 33" fill="currentColor" aria-hidden="true">
      <path d="M18.5 1.2 1.2 16.6c-.9.8-.3 2.2.9 2.2H6v12.4c0 .8.6 1.4 1.4 1.4h7.7v-9.4h6.8v9.4h7.7c.8 0 1.4-.6 1.4-1.4V18.8h3.9c1.2 0 1.8-1.4.9-2.2L19.9 1.2c-.4-.4-1-.4-1.4 0Z" />
    </svg>
  );
}

function GroupIcon() {
  return (
    <svg viewBox="0 0 65 42" fill="currentColor" aria-hidden="true">
      <circle cx="12.5" cy="11.5" r="6.8" />
      <circle cx="52.5" cy="11.5" r="6.8" />
      <circle cx="32.5" cy="9" r="8.8" />
      <path d="M0 39.5c0-8 5.6-14 12.5-14 3.1 0 5.9 1.1 8.1 3.1-3.6 3-5.6 6.7-5.9 10.9H0Z" />
      <path d="M65 39.5c0-8-5.6-14-12.5-14-3.1 0-5.9 1.1-8.1 3.1 3.6 3 5.6 6.7 5.9 10.9H65Z" />
      <path d="M16 42c0-9.6 7.4-17.4 16.5-17.4S49 32.4 49 42H16Z" />
    </svg>
  );
}

function CursorClickIcon() {
  return (
    <svg viewBox="0 0 55 58" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21.5 21.5 49 40.8l-12.6 2.4 7.8 11.3-5.4 3.2-7.6-11.4-8.3 9.4-1.4-34.2Z" />
      <path d="M16.6 3v8.6M4.4 8.8l6.3 5.8M2 21.6h8.4M28.8 8.6l-5.5 5.4M5.2 33.4l6.1-5.2" />
    </svg>
  );
}

function Swoosh({ className }) {
  return (
    <svg className={className} viewBox="0 0 258 24" preserveAspectRatio="none" aria-hidden="true">
      <path d="M0 17.3C25 10 55 1.5 88 .8c32-.6 57 5.2 84 10.7 23 3.5 53 3 86-5.2-13 6.7-33 15.7-68 17.5-30 1.2-55-6.8-80-10.3C80 9.5 40 11 0 17.3Z" fill="#b9e566" />
    </svg>
  );
}

/**
 * Customer Selection (also the idle screen): pick a saved customer or General Customer to open Billing
 * for them. A click on Home or on any empty part of the screen goes to the Dashboard. It stays open
 * otherwise: mouse movement and key presses do not close it.
 */
export default function CustomerSelectionPage() {
  const navigate = useNavigate();
  const t = useT();
  const { user } = useAuth();
  const userId = user?.id || user?._id;
  const [isSubModalOpen, setIsSubModalOpen] = useState(false);
  const columnCount = useColumnCount();

  const { data, isLoading, isError, refetch } = useQuery({
    queryKey: ['customer-selection', userId],
    queryFn: () => customerService.getCustomers({}),
    enabled: Boolean(userId),
    staleTime: 60 * 1000,
  });
  const { data: subRes } = useQuery({
    queryKey: ['my-subscription'],
    queryFn: subscriptionService.getMySubscription,
    staleTime: 5 * 60 * 1000,
    refetchOnWindowFocus: false,
  });
  const subData = subRes?.data || subRes;
  // While the status is still loading, let the user through: saving a bill is checked by the server anyway
  const hasActiveSub = subData ? Boolean(subData.hasActiveSubscription) : true;

  const customers = useMemo(() => selectableCustomers(data), [data]);
  // How many whole rows of names fit between General Customer and the hint, measured on the actual
  // screen with the actual row height. Every row that fits is shown; the list scrolls only for the rest.
  const areaRef = useRef(null);
  const [capacity, setCapacity] = useState(Infinity);
  const hasNames = customers.length > 0;
  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!hasNames || !area) return undefined;
    const measure = () => {
      const row = area.querySelector('.csel-name')?.getBoundingClientRect().height;
      if (!row) return;
      setCapacity(Math.max(1, Math.floor((area.getBoundingClientRect().height + 0.5) / row)));
    };
    measure();
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure);
      return () => window.removeEventListener('resize', measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, [hasNames, columnCount]);

  const view = useMemo(
    () => selectionLayout(customers, { columns: columnCount, capacity }),
    [customers, columnCount, capacity]
  );

  // Up/Down and Page keys scroll the list too, when it scrolls.
  const listRef = useRef(null);
  useEffect(() => {
    if (!view.scrollable) return undefined;
    const onKey = (e) => {
      const list = listRef.current;
      if (!list || e.altKey || e.ctrlKey || e.metaKey) return;
      const names = list.querySelectorAll('.csel-col:first-child .csel-name');
      const row = names.length > 1 ? names[1].offsetTop - names[0].offsetTop : list.clientHeight / 4;
      const step = { ArrowDown: row, ArrowUp: -row, PageDown: list.clientHeight, PageUp: -list.clientHeight }[e.key];
      if (!step) return;
      e.preventDefault();
      list.scrollBy({ top: step, behavior: 'smooth' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [view.scrollable]);

  // This screen is where the idle timeout leads, so here it only puts the list back to the top for the
  // next customer (no navigation, no reload)
  const { preferences } = useSettings();
  useInactivityTimeout({
    enabled: Boolean(preferences.idleScreenEnabled),
    seconds: preferences.idleScreenTimeoutSeconds,
    onTimeout: () => {
      listRef.current?.scrollTo?.({ top: 0 });
      return false;
    },
  });

  // Ask the browser to keep the display on while this screen is open and visible. The browser may say
  // no (unsupported, battery saver, hidden tab); the screen works the same either way.
  const wakeLockState = useScreenWakeLock(true);

  const goHome = useCallback(() => navigate(DASHBOARD_PATH), [navigate]);

  const openBilling = useCallback(
    (selection) => {
      if (!hasActiveSub) {
        setIsSubModalOpen(true);
        return;
      }
      const { to, state } = billingNavigation(selection);
      navigate(to, { state });
    },
    [hasActiveSub, navigate]
  );

  const handleBackgroundClick = (e) => {
    if (!isEmptyAreaTarget(e.target)) return;
    // Selecting text is not a click on empty space
    if (window.getSelection?.()?.toString()) return;
    goHome();
  };

  return (
    <>
      <div className="csel" onClick={handleBackgroundClick} data-testid="customer-selection" data-wake-lock={wakeLockState}>
        <div className="csel-top">
          <div className="csel-logo" role="img" aria-label="VEDIXA ERP">
            {/* The mark is dark blue and green, so it sits on a white tile to stand out on the teal */}
            <span className="csel-logo-mark" aria-hidden="true">
              <span className="csel-logo-crop">
                <img src={BRAND_MARK_SRC} alt="" width="180" height="180" draggable={false} />
              </span>
            </span>
            <span className="csel-logo-word" aria-hidden="true">
              <Leaves className="csel-logo-leaves" />
              <span className="csel-logo-brand">VEDIXA</span>
              <span className="csel-logo-erp">ERP</span>
            </span>
          </div>
          <button type="button" className="csel-home" onClick={goHome} {...action} data-testid="selection-home">
            <HouseIcon />
            <span>{t('select.home')}</span>
          </button>
        </div>

        <h1 className="csel-title">{t('select.title')}</h1>
        <Swoosh className="csel-swoosh" />

        <button
          type="button"
          className="csel-general"
          onClick={() => openBilling({ type: 'GENERAL' })}
          {...action}
          data-testid="selection-general"
        >
          <GroupIcon />
          <span className="csel-general-divider" aria-hidden="true" />
          <span>{t('select.general')}</span>
        </button>

        {/* The names fill all the height between General Customer and the hint */}
        <div className="csel-names" ref={areaRef}>
          {isLoading && <p className="csel-status">{t('select.loading')}</p>}
          {isError && (
            <p className="csel-status" role="alert">
              {t('select.error')}
              <button type="button" onClick={() => refetch()} {...action}>{t('select.retry')}</button>
            </p>
          )}
          {!isLoading && !isError && customers.length === 0 && <p className="csel-status">{t('select.empty')}</p>}
          {customers.length > 0 && (
            <div
              ref={listRef}
              className={view.scrollable ? 'csel-list csel-list--scroll' : 'csel-list'}
              role="group"
              aria-label={t('select.title')}
              // While the list scrolls, a click anywhere in it (between names, on the scrollbar) stays on this screen
              {...(view.scrollable ? action : {})}
              tabIndex={view.scrollable ? 0 : undefined}
              // A short list gets wider columns, so fewer names need shortening, and only the rows it fills
              style={{
                '--csel-visible-rows': view.visibleRows,
                ...(view.scrollable ? {} : { '--csel-fit': Math.max(view.columns.length, 3) }),
              }}
              data-testid="selection-grid"
            >
              {view.columns.map((column, c) => (
                <div className="csel-col" key={c}>
                  {column.map((customer) => (
                    <button
                      type="button"
                      key={customer._id}
                      className="csel-name"
                      title={customer.mobile ? `${customer.name} · ${customer.mobile}` : customer.name}
                      onClick={() => openBilling({ type: 'ADDED', customer })}
                      {...action}
                      data-testid="selection-customer"
                    >
                      {customer.name}
                    </button>
                  ))}
                </div>
              ))}
            </div>
          )}
        </div>

        <p className="csel-hint">
          <CursorClickIcon />
          <span>{t('select.hintCustomer')}</span>
          <span className="csel-hint-sep" aria-hidden="true">|</span>
          <span>{t('select.hintEmpty')}</span>
        </p>
      </div>

      <SubscriptionRequiredModal
        isOpen={isSubModalOpen}
        onClose={() => setIsSubModalOpen(false)}
        featureName="Billing & Invoices"
      />
      {/* The idle screen leads here, so a shop that leaves VEDIXA open still gets live advertisements */}
      <DashboardPromotionPopup />
    </>
  );
}

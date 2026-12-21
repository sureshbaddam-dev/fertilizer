import { useCallback, useEffect, useRef, useState } from 'react';

const errorText = (err) => err?.response?.data?.message || err?.message || 'Could not load the list.';

/**
 * Server-paged list state: filters, page, loading and error.
 * fetchPage(params) must resolve to { items, pagination: { page, limit, total } }.
 * Text filters named in `debounced` wait 350 ms after typing stops.
 */
export default function usePagedList(fetchPage, { initialFilters = {}, pageSize = 20, debounced = ['search'] } = {}) {
  const [filters, setFilters] = useState(initialFilters);
  const [applied, setApplied] = useState(initialFilters);
  const [page, setPage] = useState(1);
  const [items, setItems] = useState([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reloadKey, setReloadKey] = useState(0);
  const fetchRef = useRef(fetchPage);
  fetchRef.current = fetchPage;

  useEffect(() => {
    const typed = debounced.some((k) => filters[k] !== applied[k]);
    const t = setTimeout(() => { setApplied(filters); }, typed ? 350 : 0);
    return () => clearTimeout(t);
  }, [filters]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    const params = { page, limit: pageSize };
    for (const [k, v] of Object.entries(applied)) if (v !== '' && v !== null && v !== undefined) params[k] = v;
    fetchRef.current(params)
      .then((res) => {
        if (!alive) return;
        setItems(res?.items || []);
        setTotal(res?.pagination?.total || 0);
      })
      .catch((err) => { if (alive) { setItems([]); setError(errorText(err)); } })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [applied, page, pageSize, reloadKey]);

  const setFilter = useCallback((key, value) => {
    setFilters((f) => ({ ...f, [key]: value }));
    setPage(1);
  }, []);
  const reload = useCallback(() => setReloadKey((k) => k + 1), []);

  return { filters, setFilter, page, setPage, pageSize, items, total, loading, error, reload };
}

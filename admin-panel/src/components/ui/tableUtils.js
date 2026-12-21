// Pure helpers behind the data tables (kept free of React so they can be tested in Node).

const valueOf = (row, column) => {
  if (typeof column?.sortValue === 'function') return column.sortValue(row);
  return row?.[column?.key];
};

const compare = (a, b) => {
  const isEmpty = (v) => v === undefined || v === null || v === '';
  if (isEmpty(a) && isEmpty(b)) return 0;
  if (isEmpty(a)) return 1; // empty values last, whatever the direction
  if (isEmpty(b)) return -1;
  const da = a instanceof Date ? a.getTime() : a;
  const db = b instanceof Date ? b.getTime() : b;
  if (typeof da === 'number' && typeof db === 'number') return da - db;
  const isoDate = /^\d{4}-\d{2}-\d{2}T/;
  if (isoDate.test(da) && isoDate.test(db)) return new Date(da) - new Date(db);
  return String(da).localeCompare(String(db), 'en-IN', { numeric: true, sensitivity: 'base' });
};

/** Rows sorted by `sort` ({ key, direction: 'asc' | 'desc' }); a new array, the input is not changed. */
export const sortRows = (rows, sort, columns) => {
  if (!sort?.key) return rows;
  const column = columns.find((c) => c.key === sort.key);
  if (!column) return rows;
  const factor = sort.direction === 'desc' ? -1 : 1;
  return rows
    .map((row, index) => ({ row, index }))
    .sort((x, y) => {
      const a = valueOf(x.row, column);
      const b = valueOf(y.row, column);
      const isEmptyA = a === undefined || a === null || a === '';
      const isEmptyB = b === undefined || b === null || b === '';
      if (isEmptyA || isEmptyB) return compare(a, b) || x.index - y.index;
      return compare(a, b) * factor || x.index - y.index;
    })
    .map(({ row }) => row);
};

/** Clicking a column: ascending, then descending, then back to the original order. */
export const nextSort = (sort, key) => {
  if (!sort || sort.key !== key) return { key, direction: 'asc' };
  if (sort.direction === 'asc') return { key, direction: 'desc' };
  return null;
};

/** Rows whose shown fields contain the search text (case-insensitive). */
export const filterRows = (rows, search, columns) => {
  const q = String(search || '').trim().toLowerCase();
  if (!q) return rows;
  const keys = columns.map((c) => c.key).filter(Boolean);
  return rows.filter((row) => keys.some((k) => {
    const v = row?.[k];
    return v !== undefined && v !== null && typeof v !== 'object' && String(v).toLowerCase().includes(q);
  }) || columns.some((c) => typeof c.searchValue === 'function' && String(c.searchValue(row) || '').toLowerCase().includes(q)));
};

/** "Showing 21–40 of 95" figures for a page. */
export const pageWindow = ({ page, pageSize, total }) => {
  const pages = Math.max(1, Math.ceil((total || 0) / pageSize));
  const current = Math.min(Math.max(1, page || 1), pages);
  const from = total ? (current - 1) * pageSize + 1 : 0;
  const to = Math.min(total || 0, current * pageSize);
  return { page: current, pages, from, to, total: total || 0 };
};

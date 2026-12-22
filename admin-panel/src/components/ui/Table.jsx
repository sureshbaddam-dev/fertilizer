import React from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown, ChevronLeft, ChevronRight } from 'lucide-react';
import { SkeletonRows } from './Skeleton';
import EmptyState from './EmptyState';
import ErrorState from './ErrorState';
import { nextSort, pageWindow } from './tableUtils';

/**
 * Table with sortable headers, loading, empty and error states, and paging.
 * It shows the rows it is given: the parent decides whether sorting and paging happen in the browser or on the
 * server (pass `total` and handle `onPageChange` / `onSortChange`).
 *
 * columns: [{ key, header, render?(row), sortable?, align?: 'right', className? }]
 */
export default function Table({
  columns,
  rows,
  rowKey = (row, i) => row?._id || row?.id || i,
  sort,
  onSortChange,
  loading = false,
  error = '',
  onRetry,
  emptyTitle = 'No records found',
  emptyDescription,
  page,
  pageSize,
  total,
  onPageChange,
  onRowClick,
}) {
  const hasPaging = typeof onPageChange === 'function' && pageSize;
  const w = hasPaging ? pageWindow({ page, pageSize, total }) : null;

  return (
    <div>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-slate-200 bg-slate-50/80">
            <tr>
              {columns.map((col) => {
                const isSorted = sort?.key === col.key;
                const ariaSort = isSorted ? (sort.direction === 'asc' ? 'ascending' : 'descending') : undefined;
                return (
                  <th
                    key={col.key || col.header}
                    scope="col"
                    aria-sort={ariaSort}
                    className={`whitespace-nowrap px-4 py-2.5 text-[11px] font-semibold uppercase tracking-wide text-slate-500 ${col.align === 'right' ? 'text-right' : ''}`}
                  >
                    {col.sortable && onSortChange ? (
                      <button
                        type="button"
                        onClick={() => onSortChange(nextSort(sort, col.key))}
                        className="inline-flex items-center gap-1 uppercase hover:text-slate-800"
                      >
                        {col.header}
                        {isSorted ? (
                          sort.direction === 'asc' ? <ArrowUp className="h-3 w-3" /> : <ArrowDown className="h-3 w-3" />
                        ) : (
                          <ChevronsUpDown className="h-3 w-3 opacity-50" />
                        )}
                      </button>
                    ) : (
                      col.header
                    )}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {loading ? (
              <SkeletonRows rows={Math.min(pageSize || 5, 6)} columns={columns.length} />
            ) : error ? (
              <tr>
                <td colSpan={columns.length}>
                  <ErrorState message={error} onRetry={onRetry} />
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={columns.length}>
                  <EmptyState title={emptyTitle} description={emptyDescription} />
                </td>
              </tr>
            ) : (
              rows.map((row, i) => (
                <tr
                  key={rowKey(row, i)}
                  onClick={onRowClick ? () => onRowClick(row) : undefined}
                  className={`transition-colors hover:bg-slate-50/80 ${onRowClick ? 'cursor-pointer' : ''}`}
                >
                  {columns.map((col) => (
                    <td key={col.key || col.header} className={`px-4 py-3 align-middle text-slate-700 ${col.align === 'right' ? 'text-right' : ''} ${col.className || ''}`}>
                      {col.render ? col.render(row) : row?.[col.key]}
                    </td>
                  ))}
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {hasPaging && !error && (
        <div className="flex flex-col gap-2 border-t border-slate-100 px-4 py-3 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <span>{w.total ? `Showing ${w.from}–${w.to} of ${w.total}` : 'No records'}</span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={loading || w.page <= 1}
              onClick={() => onPageChange(w.page - 1)}
              className="rounded-md p-1.5 ring-1 ring-inset ring-slate-200 hover:bg-slate-50 disabled:opacity-40"
              aria-label="Previous page"
            >
              <ChevronLeft className="h-4 w-4" />
            </button>
            <span className="px-2 font-medium text-slate-700">Page {w.page} of {w.pages}</span>
            <button
              type="button"
              disabled={loading || w.page >= w.pages}
              onClick={() => onPageChange(w.page + 1)}
              className="rounded-md p-1.5 ring-1 ring-inset ring-slate-200 hover:bg-slate-50 disabled:opacity-40"
              aria-label="Next page"
            >
              <ChevronRight className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

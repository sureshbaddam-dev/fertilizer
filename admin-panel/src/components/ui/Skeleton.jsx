import React from 'react';

/** A grey placeholder block shown while data loads. */
export function Skeleton({ className = 'h-4 w-full' }) {
  return <div className={`animate-pulse rounded-md bg-slate-200/70 ${className}`} aria-hidden="true" />;
}

/** Placeholder table rows. */
export function SkeletonRows({ rows = 5, columns = 5 }) {
  return Array.from({ length: rows }, (_, r) => (
    <tr key={r}>
      {Array.from({ length: columns }, (__, c) => (
        <td key={c} className="px-4 py-3.5">
          <Skeleton className={`h-3.5 ${c === 0 ? 'w-40' : 'w-20'}`} />
        </td>
      ))}
    </tr>
  ));
}

export default Skeleton;

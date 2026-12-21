import React from 'react';
import vedixaLogo from '../assets/vedixa_logo.png';

// The VEDIXA logo file (707 × 353) is a wide wordmark with white space around it and navy lettering, so it
// sits on a white tile. Expanded: the whole wordmark, scaled evenly (never stretched), with only the empty
// margin trimmed. Collapsed: the "VX" emblem from the left of the same file, in a square tile.
const NATURAL = { width: 707, height: 353 };
const EMBLEM = { x: 22, y: 84, size: 172 }; // square around the emblem, in image pixels

export default function BrandLogo({ isCompact = false }) {
  if (isCompact) {
    const tile = 40;
    const scale = (tile - 6) / EMBLEM.size;
    return (
      <span className="relative block h-10 w-10 shrink-0 overflow-hidden rounded-lg bg-white shadow-sm ring-1 ring-white/20" title="VEDIXA Control Center">
        <img
          src={vedixaLogo}
          alt="VEDIXA"
          draggable="false"
          style={{
            position: 'absolute',
            width: NATURAL.width * scale,
            height: NATURAL.height * scale,
            maxWidth: 'none',
            left: 3 - EMBLEM.x * scale,
            top: 3 - EMBLEM.y * scale,
          }}
        />
      </span>
    );
  }
  return (
    <span className="flex min-w-0 flex-col">
      <span className="block h-[46px] w-[176px] overflow-hidden rounded-lg bg-white px-1 shadow-sm ring-1 ring-white/20">
        <img src={vedixaLogo} alt="VEDIXA — Empowering Agri Businesses" draggable="false" className="h-full w-full object-cover object-center" />
      </span>
      <span className="mt-1.5 pl-0.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-teal-300">Control Center</span>
    </span>
  );
}

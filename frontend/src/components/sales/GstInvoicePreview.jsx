import { useMemo, useRef, useState } from 'react';
import { buildPrintableInvoiceHtml } from '../../utils/invoicePrintHelper';

/**
 * On-screen preview of the GST tax invoice: the very document that Print produces, shown in a
 * frame at its A4 width and full height (no inner scrollbar).
 */
export default function GstInvoicePreview({ invoice, shopSettings, className = '' }) {
  const html = useMemo(() => buildPrintableInvoiceHtml(invoice, shopSettings), [invoice, shopSettings]);
  const frameRef = useRef(null);
  const [height, setHeight] = useState(1100);

  const fitHeight = () => {
    const doc = frameRef.current?.contentDocument;
    if (doc?.body) setHeight(Math.ceil(doc.documentElement.scrollHeight) + 8);
  };

  return (
    <div className={`bg-white rounded-xl border border-gray-200 shadow-sm overflow-x-auto ${className}`} data-testid="gst-invoice-preview">
      <iframe
        ref={frameRef}
        title="Tax invoice preview"
        srcDoc={html}
        onLoad={fitHeight}
        sandbox="allow-same-origin"
        className="block mx-auto border-0"
        style={{ width: '210mm', maxWidth: 'none', height }}
      />
    </div>
  );
}

/**
 * Makes untrusted text safe to place inside HTML (element content or quoted attributes).
 * Customer names, notes, product names and shop details can contain characters such as < or ",
 * and must never become markup or script in printed documents.
 */
export const escapeHtml = (value) =>
  String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

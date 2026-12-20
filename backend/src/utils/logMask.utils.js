/**
 * Masks an e-mail address for log lines: keeps the first two characters of the name and the domain, so support
 * can still tell accounts apart without the logs holding full addresses (personal data).
 *   maskEmail('ravi.kumar@example.com') -> 'ra********@example.com'
 */
export const maskEmail = (email) => {
  const value = String(email || '').trim();
  const at = value.lastIndexOf('@');
  if (at < 1) return value ? '***' : '';
  const name = value.slice(0, at);
  return `${name.slice(0, 2)}${'*'.repeat(Math.max(name.length - 2, 1))}${value.slice(at)}`;
};

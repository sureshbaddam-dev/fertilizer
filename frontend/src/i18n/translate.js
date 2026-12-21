import { translations } from './translations.js';

/** Text for a key in the given language, falling back to English, then to the key itself. */
export function translate(language, key, vars) {
  const text = translations[language]?.[key] ?? translations.en[key] ?? key;
  if (!vars) return text;
  return text.replace(/\{(\w+)\}/g, (match, name) => (vars[name] !== undefined ? String(vars[name]) : match));
}

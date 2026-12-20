// PostCSS step after Tailwind: the generated rules for the brand colours written as arbitrary values
// (bg-[#047857], hover:bg-[#036448], focus:ring-[#00783C]/20 …) read their colour from a CSS
// variable instead of a fixed value, so the chosen theme can change them. The variables default to
// the very same colours (see styles/globals.css), so the default theme looks exactly as before.

export const BRAND_HEX_COLOURS = {
  '047857': [4, 120, 87],
  '00783c': [0, 120, 60],
  '036448': [3, 100, 72],
  '065f46': [6, 95, 70],
};

export const brandVarName = (hex) => `--brand-rgb-${hex.toLowerCase()}`;

const selectorPattern = new RegExp(`\\\\\\[\\\\#(${Object.keys(BRAND_HEX_COLOURS).join('|')})\\\\\\]`, 'i');

/** Rewrites one declaration value; returns it unchanged when it holds none of the brand colours. */
export function rewriteBrandColour(value, hex) {
  const key = hex.toLowerCase();
  const [r, g, b] = BRAND_HEX_COLOURS[key];
  const v = `var(${brandVarName(key)})`;
  return value
    .replace(new RegExp(`rgb\\(\\s*${r}\\s+${g}\\s+${b}(\\s*/)`, 'g'), `rgb(${v}$1`)
    .replace(new RegExp(`rgb\\(\\s*${r}\\s+${g}\\s+${b}\\s*\\)`, 'g'), `rgb(${v})`)
    .replace(new RegExp(`#${key}\\b`, 'gi'), `rgb(${v})`);
}

export default function themeColorVars() {
  return {
    postcssPlugin: 'vedixa-theme-color-vars',
    Rule(rule) {
      const match = selectorPattern.exec(rule.selector);
      if (!match) return;
      rule.walkDecls((decl) => {
        decl.value = rewriteBrandColour(decl.value, match[1]);
      });
    },
  };
}
themeColorVars.postcss = true;

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import postcss from 'postcss';
import themeColorVars, { BRAND_HEX_COLOURS, brandVarName, rewriteBrandColour } from '../build-tools/themeColorVars.mjs';
import tailwindConfig from '../tailwind.config.js';

const css = readFileSync(new URL('../src/styles/globals.css', import.meta.url), 'utf8');
const rootBlock = css.slice(css.indexOf(':root {'), css.indexOf("html[data-theme='emerald-modern']"));
const themeBlock = css.slice(css.indexOf("html[data-theme='emerald-modern'] {"));
const cssVar = (block, name) => block.match(new RegExp(`${name}:\\s*([^;]+);`))?.[1].trim();
const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(' ');

test('default theme: every brand variable is exactly the original colour (the app looks as before)', () => {
  const original = {
    '--brand-50': '#ECFDF5', '--brand-100': '#D1FAE5', '--brand-200': '#A7F3D0', '--brand-300': '#6EE7B7', '--brand-400': '#34D399',
    '--brand-500': '#0A8A45', '--brand-600': '#00783C', '--brand-700': '#00783C', '--brand-800': '#006E36', '--brand-900': '#047857',
    '--brand-agri-700': '#006E36', '--brand-agri-800': '#0B7A3D',
  };
  for (const [name, hex] of Object.entries(original)) assert.equal(cssVar(rootBlock, name), hexToRgb(hex), name);
  for (const [hex, rgb] of Object.entries(BRAND_HEX_COLOURS)) {
    assert.equal(cssVar(rootBlock, brandVarName(hex)), rgb.join(' '), hex);
    assert.equal(hexToRgb(`#${hex}`), rgb.join(' '), `${hex} table entry`);
  }
});

test('Emerald Modern changes every brand variable', () => {
  for (const name of ['--brand-50', '--brand-500', '--brand-600', '--brand-900', ...Object.keys(BRAND_HEX_COLOURS).map(brandVarName)]) {
    const value = cssVar(themeBlock, name);
    assert.ok(value, `${name} set in the theme`);
    assert.notEqual(value, cssVar(rootBlock, name), `${name} differs`);
  }
  assert.ok(cssVar(themeBlock, '--color-page'));
});

test('Tailwind brand palettes read the variables', () => {
  const { emerald, green, agri } = tailwindConfig.theme.extend.colors;
  assert.equal(emerald[600], 'rgb(var(--brand-600) / <alpha-value>)');
  assert.equal(green[900], 'rgb(var(--brand-900) / <alpha-value>)');
  assert.equal(agri[800], 'rgb(var(--brand-agri-800) / <alpha-value>)');
});

test('generated rules for the brand hex classes use the variables, with opacity kept; other rules are untouched', async () => {
  const input = [
    '.bg-\\[\\#047857\\]{--tw-bg-opacity:1;background-color:rgb(4 120 87 / var(--tw-bg-opacity, 1))}',
    '.focus\\:ring-\\[\\#00783C\\]\\/20:focus{--tw-ring-color:rgb(0 120 60 / 0.2)}',
    '.accent-\\[\\#047857\\]{accent-color:#047857}',
    '.hover\\:bg-\\[\\#036448\\]:hover{background-color:rgb(3 100 72 / var(--tw-bg-opacity, 1))}',
    '.text-red{color:rgb(4 120 87)}',
  ].join('\n');
  const out = (await postcss([themeColorVars()]).process(input, { from: undefined })).css;
  assert.match(out, /background-color:rgb\(var\(--brand-rgb-047857\) \/ var\(--tw-bg-opacity, 1\)\)/);
  assert.match(out, /--tw-ring-color:rgb\(var\(--brand-rgb-00783c\) \/ 0\.2\)/);
  assert.match(out, /accent-color:rgb\(var\(--brand-rgb-047857\)\)/);
  assert.match(out, /rgb\(var\(--brand-rgb-036448\) \/ var\(--tw-bg-opacity, 1\)\)/);
  assert.match(out, /\.text-red\{color:rgb\(4 120 87\)\}/, 'a rule without the brand class keeps its colour');
  assert.equal(rewriteBrandColour('1px solid rgb(0 0 0)', '047857'), '1px solid rgb(0 0 0)');
});

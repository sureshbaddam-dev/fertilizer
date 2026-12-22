/** @type {import('tailwindcss').Config} */
export default {
  content: [
    './index.html',
    './src/**/*.{js,ts,jsx,tsx}',
  ],
  theme: {
    extend: {
      // Same typeface and weights as the shop website: Inter for English, Noto Sans Telugu for Telugu (bundled)
      fontFamily: {
        sans: ['Inter Variable', 'Noto Sans Telugu Variable', 'Segoe UI', 'system-ui', 'sans-serif'],
      },
      // Control Center palette: deep navy navigation, teal (primary) and blue (information) accents
      colors: {
        navy: {
          950: '#081020',
          900: '#0C1629',
          800: '#122039',
          700: '#1A2C4B',
          600: '#26395C',
          500: '#3A4F75',
          300: '#94A3C0',
          200: '#C3CDE0',
        },
      },
      boxShadow: {
        card: '0 1px 2px rgba(15, 23, 42, 0.04), 0 1px 3px rgba(15, 23, 42, 0.06)',
        raised: '0 4px 12px rgba(15, 23, 42, 0.08)',
      },
      fontWeight: {
        bold: '600',
        extrabold: '600',
        black: '700',
      },
    },
  },
  plugins: [],
};

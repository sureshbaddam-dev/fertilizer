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
      fontWeight: {
        bold: '600',
        extrabold: '600',
        black: '700',
      },
    },
  },
  plugins: [],
};

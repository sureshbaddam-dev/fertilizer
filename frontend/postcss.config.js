import { fileURLToPath } from 'node:url';
import tailwindcss from 'tailwindcss';
import autoprefixer from 'autoprefixer';
import themeColorVars from './build-tools/themeColorVars.mjs';

export default {
  // themeColorVars runs after Tailwind so it sees the generated utility rules (theme support).
  // The Tailwind config is named explicitly so builds work from any working directory.
  plugins: [
    tailwindcss({ config: fileURLToPath(new URL('./tailwind.config.js', import.meta.url)) }),
    themeColorVars(),
    autoprefixer(),
  ],
};

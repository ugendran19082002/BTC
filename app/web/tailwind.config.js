/** @type {import('tailwindcss').Config} */
export default {
  // Preflight off on purpose: this app has its own hand-written stylesheet and
  // Tailwind's reset would fight it. Tailwind is here for the shadcn-style
  // components only.
  corePlugins: { preflight: false },
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        border: 'var(--line)',
        input: 'var(--line)',
        ring: 'var(--accent)',
        background: 'var(--panel)',
        foreground: 'var(--text)',
        muted: { DEFAULT: 'var(--panel-2)', foreground: 'var(--muted)' },
        elevated: 'var(--panel-3)',
        accent: { DEFAULT: 'var(--panel-2)', foreground: 'var(--text)' },
        primary: { DEFAULT: 'var(--accent-fill)', foreground: 'var(--accent-ink)' },
        popover: { DEFAULT: 'var(--panel)', foreground: 'var(--text)' },
      },
      // The corners and the number font are tokens: the phone's in styles.css, the desk's in desk.css.
      borderRadius: { DEFAULT: 'var(--r)', sm: 'var(--r-sm)', md: 'var(--r-md)', lg: 'var(--r-lg)', xl: 'var(--r-xl)', '2xl': 'var(--r-2xl)' },
      fontFamily: { mono: 'var(--font-num)' },
      keyframes: {
        in: { from: { opacity: '0', transform: 'translateY(-4px)' }, to: { opacity: '1', transform: 'none' } },
      },
      animation: { in: 'in 120ms ease-out' },
    },
  },
  plugins: [],
};

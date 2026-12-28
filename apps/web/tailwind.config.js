/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#111827',
        'ink-soft': '#4B5563',
        muted: '#6B7280',
        paper: '#FFFFFF',
        sidebar: '#F7F8F9',
        subtle: '#F9FAFB',
        hover: '#F3F4F6',
        active: '#EBEEF2',
        surface: '#FFFFFF',
        line: '#E5E7EB',
        'line-subtle': '#F0F2F5',
        'line-strong': '#D1D5DB',
        accent: {
          DEFAULT: '#1D4ED8',
          dark: '#1E40AF',
          soft: '#EFF6FF',
        },
        signal: {
          DEFAULT: '#15803D',
          soft: '#F0FDF4',
        },
        warn: {
          DEFAULT: '#B45309',
          soft: '#FFFBEB',
        },
        danger: {
          DEFAULT: '#B91C1C',
          soft: '#FEF2F2',
        },
        info: {
          DEFAULT: '#1D4ED8',
          soft: '#EFF6FF',
        },
      },
      fontFamily: {
        sans: ['Inter', 'ui-sans-serif', 'system-ui', '-apple-system', 'sans-serif'],
        mono: ['"JetBrains Mono Variable"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      fontSize: {
        '2xs': ['0.75rem', { lineHeight: '1rem' }],
      },
      borderRadius: {
        xs: '4px',
        sm: '4px',
        DEFAULT: '6px',
        md: '6px',
        lg: '6px',
      },
      boxShadow: {
        card: 'none',
        pop: '0 8px 24px -8px rgba(17, 24, 39, 0.14), 0 0 0 1px rgba(229, 231, 235, 1)',
      },
      keyframes: {
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(3px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-200% 0' },
          '100%': { backgroundPosition: '200% 0' },
        },
      },
      animation: {
        'fade-up': 'fade-up 160ms ease-out both',
        shimmer: 'shimmer 1.6s linear infinite',
      },
    },
  },
  plugins: [],
};

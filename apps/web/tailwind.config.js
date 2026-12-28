/** @type {import('tailwindcss').Config} */
export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        ink: '#15171A',
        'ink-soft': '#3D424A',
        muted: '#6C7178',
        paper: '#F5F4EF',
        surface: '#FFFFFF',
        line: '#E3E1D8',
        'line-strong': '#CFCCC0',
        accent: {
          DEFAULT: '#D6461D',
          dark: '#B13713',
          soft: '#FBEde7',
        },
        signal: {
          DEFAULT: '#1F6F4E',
          soft: '#E8F2ED',
        },
        warn: {
          DEFAULT: '#9A6700',
          soft: '#FBF3DE',
        },
        danger: {
          DEFAULT: '#B42318',
          soft: '#FDECEA',
        },
        info: {
          DEFAULT: '#2563A8',
          soft: '#EAF1F8',
        },
      },
      fontFamily: {
        sans: ['Inter', '"Instrument Sans Variable"', 'ui-sans-serif', 'system-ui', 'sans-serif'],
        mono: ['"JetBrains Mono Variable"', 'ui-monospace', 'SFMono-Regular', 'monospace'],
      },
      fontSize: {
        '2xs': ['0.6875rem', { lineHeight: '1rem' }],
      },
      borderRadius: {
        xs: '3px',
        sm: '4px',
        DEFAULT: '5px',
        md: '6px',
        lg: '8px',
      },
      boxShadow: {
        card: '0 1px 0 0 rgba(21,23,26,0.04)',
        pop: '0 10px 30px -12px rgba(21,23,26,0.28), 0 0 0 1px rgba(21,23,26,0.08)',
      },
      keyframes: {
        'fade-up': {
          from: { opacity: '0', transform: 'translateY(4px)' },
          to: { opacity: '1', transform: 'translateY(0)' },
        },
        shimmer: {
          '0%': { backgroundPosition: '-200% 0' },
          '100%': { backgroundPosition: '200% 0' },
        },
      },
      animation: {
        'fade-up': 'fade-up 220ms ease-out both',
        shimmer: 'shimmer 1.6s linear infinite',
      },
    },
  },
  plugins: [],
};

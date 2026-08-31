/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,html}"],
  theme: {
    extend: {
      colors: {
        ink: {
          950: "#0c0f12",
          900: "#141a1f",
          800: "#1a2229",
          700: "#243039",
        },
        mist: "#e7eef4",
        mute: "#8b9bab",
        accent: "#3ecf8e",
        steer: "#5eb1ff",
        throttle: "#f0b429",
        danger: "#e45858",
      },
      fontFamily: {
        sans: ['"IBM Plex Sans"', "Segoe UI", "sans-serif"],
        mono: ['"IBM Plex Mono"', "Consolas", "monospace"],
      },
    },
  },
  plugins: [],
};

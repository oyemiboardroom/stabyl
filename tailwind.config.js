/** @type {import('tailwindcss').Config} */
// Colours are the Stabyl Product Design System's semantic tokens (src/styles/stabyl-tokens.css).
// They are hex-with-alpha CSS variables, so Tailwind opacity modifiers (bg-x/50) do not apply: use a token instead.
const v = (name) => `var(--${name})`;
const sentiment = (s) => ({
  DEFAULT: v(`sentiment-${s}-default`),
  subtle: v(`sentiment-${s}-subtle`),
  text: v(`sentiment-${s}-text`),
  "on-subtle": v(`sentiment-${s}-on-subtle`),
  "on-default": v(`sentiment-${s}-on-default`),
});

export default {
  darkMode: ["selector", '[data-theme="dark"]'],
  content: ["./index.html", "./src/**/*.{js,jsx}"],
  theme: {
    extend: {
      colors: {
        transparent: "transparent",
        current: "currentColor",
        screen: v("bg-screen"),
        elevated: v("bg-elevated"),
        surface: v("bg-surface"),
        subtle: v("bg-subtle"),
        neutral: v("bg-neutral"),
        overlay: v("bg-overlay"),
        inverse: v("bg-inverse"),
        brand: {
          blue: v("bg-brand-blue"),
          "blue-subtle": v("bg-brand-blue-subtle"),
          green: v("bg-brand-green"),
          "green-subtle": v("bg-brand-green-subtle"),
        },
        fg: {
          primary: v("text-primary"),
          secondary: v("text-secondary"),
          tertiary: v("text-tertiary"),
          placeholder: v("text-placeholder"),
          disabled: v("text-disabled"),
          inverse: v("text-inverse"),
          "on-brand": v("text-on-brand"),
          "on-accent": v("text-on-accent"),
          brand: v("text-brand"),
          link: v("text-link"),
          error: v("text-error"),
        },
        stroke: {
          soft: v("stroke-soft"),
          mild: v("stroke-mild"),
          strong: v("stroke-strong"),
          focus: v("stroke-focus"),
        },
        positive: sentiment("positive"),
        warning: sentiment("warning"),
        negative: sentiment("negative"),
        info: sentiment("info"),
      },
      fontFamily: {
        display: [v("font-display")],
        body: [v("font-body")],
      },
      fontSize: {
        badge: ["11px", "12px"],
        caption: ["12px", "16px"],
        body: ["14px", "20px"],
        "body-lg": ["16px", "24px"],
        "title-h6": ["24px", "32px"],
        "title-h5": ["30px", "38px"],
        "title-h4": ["36px", "44px"],
      },
      borderRadius: {
        DEFAULT: v("radius-xs"),
        sm: v("radius-xs"),
        md: v("radius-md"),
        lg: v("radius-md"),
        xl: v("radius-xl"),
        xxl: v("radius-xxl"),
      },
      boxShadow: {
        xs: v("shadow-xs"),
        sm: v("shadow-sm"),
        md: v("shadow-md"),
        lg: v("shadow-lg"),
        xl: v("shadow-xl"),
        xxl: v("shadow-xxl"),
      },
      maxWidth: {
        content: v("content-desktop"),
      },
    },
  },
  plugins: [],
};

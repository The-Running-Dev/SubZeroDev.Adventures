import type { ButtonHTMLAttributes } from "react";

/** Line icons, drawn on a 24-unit grid and stroked in `currentColor`. */
const paths = {
  sync: (
    <>
      <path d="M20 11a8 8 0 0 0-14.5-4.5L4 8" />
      <path d="M4 4v4h4" />
      <path d="M4 13a8 8 0 0 0 14.5 4.5L20 16" />
      <path d="M20 20v-4h-4" />
    </>
  ),
  trash: (
    <>
      <path d="M4 7h16" />
      <path d="M9 7V4h6v3" />
      <path d="M6 7l1 13h10l1-13" />
      <path d="M10 11v5M14 11v5" />
    </>
  ),
  check: <path d="M5 12.5l4.5 4.5L19 7" />,
  close: <path d="M6 6l12 12M18 6L6 18" />,
  download: (
    <>
      <path d="M12 4v11" />
      <path d="M7.5 11L12 15.5 16.5 11" />
      <path d="M5 20h14" />
    </>
  ),
  play: <path d="M8 5l11 7-11 7z" />,
  save: (
    <>
      <path d="M5 4h11l3 3v13H5z" />
      <path d="M8 4v5h7V4" />
      <path d="M8 20v-6h8v6" />
    </>
  ),
  mailCheck: (
    <>
      <path d="M4 6h16v12H4z" />
      <path d="M4 7l8 6 8-6" />
    </>
  ),
  plus: <path d="M12 5v14M5 12h14" />,
  upload: (
    <>
      <path d="M12 16V5" />
      <path d="M7.5 9.5L12 5l4.5 4.5" />
      <path d="M5 20h14" />
    </>
  ),
  file: (
    <>
      <path d="M6 3h8l4 4v14H6z" />
      <path d="M14 3v4h4" />
    </>
  ),
  chevronLeft: <path d="M15 5l-7 7 7 7" />,
  chevronRight: <path d="M9 5l7 7-7 7" />,
  camera: (
    <>
      <path d="M4 8h4l2-3h4l2 3h4v11H4z" />
      <path d="M12 16.5a3 3 0 1 0 0-6 3 3 0 0 0 0 6z" />
    </>
  ),
} as const;

export type IconName = keyof typeof paths;

/**
 * A square, icon-only button. The label is the accessible name; `hint` is the longer
 * tooltip for an action whose icon alone does not say what it does. `busy` swaps the
 * icon for a spinner and disables the button while its own request runs, so a slow
 * action shows it started and cannot be sent twice.
 */
export function IconButton({
  icon,
  label,
  hint,
  tone = "default",
  busy = false,
  disabled,
  className = "",
  ...props
}: Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "title"> & {
  icon: IconName;
  label: string;
  hint?: string;
  tone?: "default" | "danger";
  busy?: boolean;
}) {
  return (
    <button
      type="button"
      {...props}
      disabled={disabled || busy}
      aria-busy={busy || undefined}
      aria-label={label}
      title={hint ?? label}
      className={`icon-button icon-button--${tone}${busy ? " icon-button--busy" : ""} ${className}`.trim()}
    >
      {busy ? (
        <span className="icon-button-spinner" aria-hidden="true" />
      ) : (
        <svg
          viewBox="0 0 24 24"
          width="18"
          height="18"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="square"
          strokeLinejoin="miter"
          aria-hidden="true"
          focusable="false"
        >
          {paths[icon]}
        </svg>
      )}
    </button>
  );
}

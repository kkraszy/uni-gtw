import { JSX } from "preact";

const VARIANT_CLASS = {
  primary: "bg-blue-600 hover:bg-blue-500 text-white",
  secondary: "bg-zinc-700 hover:bg-zinc-600 text-zinc-100",
  danger: "bg-red-800 hover:bg-red-700 text-zinc-100",
  ghost: "bg-transparent hover:bg-zinc-800 border border-zinc-700 text-zinc-100",
} as const;

const SIZE_CLASS = {
  sm: "text-xs py-1 px-2 rounded",
  md: "text-sm py-2 px-3 rounded-lg",
  lg: "text-sm font-medium py-2.5 px-4 rounded-lg",
} as const;

type Variant = keyof typeof VARIANT_CLASS;
type Size = keyof typeof SIZE_CLASS;

interface ButtonProps extends JSX.HTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  disabled?: boolean;
}

export function Button({
  variant = "secondary",
  size = "sm",
  class: cls = "",
  disabled,
  children,
  ...rest
}: ButtonProps) {
  return (
    <button
      {...rest}
      disabled={disabled}
      class={`${VARIANT_CLASS[variant]} ${SIZE_CLASS[size]} disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer border-0 transition-colors ${cls}`}
    >
      {children}
    </button>
  );
}

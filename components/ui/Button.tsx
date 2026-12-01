import { forwardRef } from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "./cn";
import { Spinner } from "./Spinner";

/**
 * The single source of truth for buttons. Never hand-roll one.
 *
 * Styled with class-variance-authority for typed, composable variants. The
 * exported variant/size names and `ButtonProps` shape are unchanged, so every
 * existing call site keeps working.
 */
const buttonVariants = cva(
  "group/btn relative inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg font-semibold touch-manipulation " +
    "transition-[transform,background-color,border-color,color,opacity,box-shadow] duration-150 ease-draw select-none " +
    "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/70 focus-visible:ring-offset-2 focus-visible:ring-offset-canvas " +
    "active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 disabled:active:scale-100",
  {
    variants: {
      variant: {
        primary: "bg-accent text-accent-foreground shadow-sm hover:bg-accent-bright",
        secondary: "border border-strong bg-elevated text-primary shadow-sm hover:bg-overlay",
        ghost: "text-secondary hover:bg-overlay hover:text-primary",
        danger: "bg-danger text-white shadow-sm hover:bg-danger/90",
        // On an imaging surface (pure black): quiet glass, white type.
        imaging:
          "border border-white/15 bg-white/[0.06] text-white backdrop-blur-md hover:bg-white/[0.14] aria-pressed:border-white/40 aria-pressed:bg-white aria-pressed:text-black focus-visible:ring-white/70 focus-visible:ring-offset-black",
      },
      size: {
        sm: "h-9 px-3 text-sm",
        md: "h-10 px-4 text-sm",
        lg: "h-11 px-5 text-base",
      },
    },
    defaultVariants: { variant: "primary", size: "md" },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  loading?: boolean;
  /** Keep the full label. The default truncates a single line. */
  wrap?: boolean;
  /** Icon rendered before the label. */
  leadingIcon?: React.ReactNode;
  /** Icon rendered after the label. */
  trailingIcon?: React.ReactNode;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = "primary",
      size = "md",
      loading = false,
      wrap = false,
      leadingIcon,
      trailingIcon,
      disabled,
      className,
      children,
      type = "button",
      ...props
    },
    ref
  ) => {
    return (
      <button
        ref={ref}
        type={type}
        disabled={disabled || loading}
        aria-busy={loading || undefined}
        className={cn(
          buttonVariants({ variant, size }),
          wrap && "h-auto whitespace-normal",
          className
        )}
        {...props}
      >
        {loading ? (
          <Spinner size="sm" label="Loading" />
        ) : (
          leadingIcon && (
            <span className="shrink-0 [&_svg]:h-4 [&_svg]:w-4">{leadingIcon}</span>
          )
        )}
        {children && (
          <span className={wrap ? "min-w-0 whitespace-normal text-left" : "truncate"}>
            {children}
          </span>
        )}
        {!loading && trailingIcon && (
          <span className="shrink-0 transition-transform duration-150 ease-draw group-hover/btn:translate-x-0.5 motion-reduce:group-hover/btn:translate-x-0 [&_svg]:h-4 [&_svg]:w-4">
            {trailingIcon}
          </span>
        )}
      </button>
    );
  }
);
Button.displayName = "Button";

export { buttonVariants };

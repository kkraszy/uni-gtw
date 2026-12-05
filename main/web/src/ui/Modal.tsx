import { useEffect } from "preact/hooks";
import { createPortal } from "preact/compat";
import { ComponentChildren } from "preact";
import { X } from "lucide-preact";
import { Button } from "./Button";
import { m } from "../paraglide/messages.js";

interface ModalProps {
  title: string;
  onOk?: () => void;
  onCancel: () => void;
  okLabel?: string;
  okDisabled?: boolean;
  okVariant?: "primary" | "danger";
  hideCloseButton?: boolean;
  /** Wider dialog for forms and wizards. */
  size?: "md" | "lg";
  /** Custom footer; replaces the OK/Cancel buttons. */
  footer?: ComponentChildren;
  children: ComponentChildren;
}

/**
 * Dialog: centred on desktop, a bottom sheet on phones.
 */
export function Modal({
  title,
  onOk,
  onCancel,
  okLabel = "OK",
  okDisabled = false,
  okVariant = "primary",
  hideCloseButton = false,
  size = "md",
  footer,
  children,
}: ModalProps) {
  useEffect(() => {
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, [onCancel]);

  const footerContent =
    footer ??
    (onOk && (
      <>
        <Button size="lg" onClick={onCancel}>
          {m.cancel()}
        </Button>
        <Button size="lg" variant={okVariant} onClick={onOk} disabled={okDisabled}>
          {okLabel}
        </Button>
      </>
    ));

  return createPortal(
    <div
      class="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-[1px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onCancel();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        class={`bg-zinc-900 border border-zinc-700 w-full ${
          size === "lg" ? "sm:max-w-xl" : "sm:max-w-md"
        } sm:mx-4 flex flex-col max-h-[92vh] shadow-2xl rounded-t-2xl sm:rounded-xl`}
      >
        {/* Title bar */}
        <div class="flex items-center gap-2 px-4 py-3 border-b border-zinc-800">
          <span class="flex-1 font-semibold text-base text-zinc-100 truncate">{title}</span>
          {!hideCloseButton && (
            <button
              class="w-8 h-8 -mr-1 flex items-center justify-center rounded-lg text-zinc-400 hover:text-zinc-100 hover:bg-zinc-800 bg-transparent border-0 cursor-pointer"
              onClick={onCancel}
              aria-label={m.close()}
            >
              <X size={18} />
            </button>
          )}
        </div>

        {/* Scrollable content */}
        <div class="flex-1 overflow-y-auto p-4">{children}</div>

        {/* Footer */}
        {footerContent && (
          <div class="flex gap-2 justify-end px-4 py-3 border-t border-zinc-800 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            {footerContent}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

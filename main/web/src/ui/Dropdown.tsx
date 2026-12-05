import { useState, useEffect, useRef } from "preact/hooks";
import { ComponentChildren } from "preact";

export interface DropdownItem {
  label: string;
  icon?: ComponentChildren;
  onClick: () => void;
  danger?: boolean;
}

interface DropdownProps {
  trigger: ComponentChildren;
  items: DropdownItem[];
  /** Accessible name / tooltip of the trigger button. */
  label?: string;
  /** Larger, touch-friendly trigger. */
  large?: boolean;
  testId?: string;
}

export function Dropdown({ trigger, items, label, large, testId }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const handleClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", handleClick);
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("mousedown", handleClick);
      document.removeEventListener("keydown", handleKey);
    };
  }, [open]);

  return (
    <div class="relative inline-block" ref={containerRef}>
      <button
        type="button"
        data-testid={testId}
        title={label}
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        class={`flex items-center justify-center ${
          large ? "w-9 h-11 rounded-lg" : "w-6 h-6 rounded"
        } text-zinc-500 hover:text-zinc-200 hover:bg-zinc-800 bg-transparent border-0 cursor-pointer`}
      >
        {trigger}
      </button>
      {open && (
        <div
          role="menu"
          class="absolute right-0 top-full mt-1 z-30 bg-zinc-800 border border-zinc-700 rounded-lg shadow-xl min-w-[180px] py-1"
        >
          {items.map((item, i) => (
            <button
              key={i}
              type="button"
              role="menuitem"
              onClick={() => {
                item.onClick();
                setOpen(false);
              }}
              class={`w-full text-left px-3 py-2.5 text-sm flex items-center gap-2.5 bg-transparent border-0 cursor-pointer ${
                item.danger ? "text-red-400 hover:bg-red-900/30" : "text-zinc-200 hover:bg-zinc-700"
              }`}
            >
              {item.icon && <span class="shrink-0 opacity-80">{item.icon}</span>}
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

import { useEffect, useRef, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { createPortal } from 'react-dom';

let nextLayerId = 1;
const activeModalStack: number[] = [];

export function useTopModalEscape(open: boolean, onClose: () => void) {
  const idRef = useRef<number>(0);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const id = nextLayerId++;
    idRef.current = id;
    activeModalStack.push(id);

    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && activeModalStack[activeModalStack.length - 1] === id) {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeRef.current();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('keydown', onKey, true);
      const idx = activeModalStack.indexOf(id);
      if (idx >= 0) activeModalStack.splice(idx, 1);
    };
  }, [open]);
}

interface ModalProps {
  open: boolean;
  title: string;
  compact?: boolean;
  medium?: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function Modal({ open, title, compact = false, medium = false, onClose, children }: ModalProps) {
  useTopModalEscape(open, onClose);

  if (!open) return null;

  const boxClass = compact
    ? 'surface border hairline shadow-2xl rounded-xl overflow-hidden w-full max-w-md max-h-[82vh] flex flex-col modal-pop-anim'
    : medium
      ? 'surface border hairline shadow-2xl rounded-xl overflow-hidden w-full max-w-lg max-h-[84vh] flex flex-col modal-pop-anim'
      : 'surface border hairline shadow-2xl rounded-xl overflow-hidden w-full max-w-2xl h-[540px] max-h-[85vh] flex flex-col modal-pop-anim';

  return createPortal(
    <div
      className="fixed inset-0 bg-black/55 flex items-center justify-center p-4 z-50 modal-bg-anim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className={boxClass}>
        <div className="px-5 py-3 border-b hairline flex items-center justify-between surface-alt shrink-0">
          <span className="text-sm font-semibold tracking-tight truncate pr-3" title={title}>
            {title}
          </span>
          <button
            type="button"
            onClick={onClose}
            title="Close (Esc)"
            className="p-1 rounded-md ink-muted hover:ink hover:bg-[var(--surface)] inline-flex items-center gap-1 cursor-pointer shrink-0"
          >
            <X size={15} />
          </button>
        </div>
        <div className="p-5 flex-1 overflow-y-auto flex flex-col min-h-0">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

import { useEffect, type ReactNode } from 'react';

interface ModalProps {
  open: boolean;
  title: string;
  compact?: boolean;
  onClose: () => void;
  children: ReactNode;
}

export function Modal({ open, title, compact = false, onClose, children }: ModalProps) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="fixed inset-0 bg-black/60 flex items-center justify-center p-4 z-50 modal-bg-anim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        className={
          compact
            ? 'surface border-2 strong-border rounded-xl overflow-hidden w-full max-w-md max-h-[82vh] flex flex-col modal-pop-anim'
            : 'surface border-2 strong-border rounded-xl overflow-hidden w-full max-w-2xl h-[540px] max-h-[85vh] flex flex-col modal-pop-anim'
        }
      >
        <div className="px-5 py-3 border-b hairline flex items-center justify-between surface-alt shrink-0">
          <span className="mono text-xs tracking-[0.16em] uppercase font-extrabold">{title}</span>
          <button
            type="button"
            onClick={onClose}
            className="mono text-xs font-bold ink-muted hover:ink cursor-pointer"
          >
            ESC ×
          </button>
        </div>
        <div className="p-5 flex-1 overflow-y-auto flex flex-col min-h-0">{children}</div>
      </div>
    </div>
  );
}

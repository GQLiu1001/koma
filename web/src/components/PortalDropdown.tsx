import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { createPortal } from 'react-dom';

interface PortalDropdownProps {
  open: boolean;
  onClose: () => void;
  triggerRef: RefObject<HTMLElement | null>;
  minWidth?: number;
  maxHeightCap?: number;
  children: ReactNode;
}

export function PortalDropdown({
  open,
  onClose,
  triggerRef,
  minWidth = 224,
  maxHeightCap = 264,
  children,
}: PortalDropdownProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number }>({
    top: 0,
    left: 12,
    width: minWidth,
    maxHeight: 260,
  });

  const updatePosition = () => {
    const trigger = triggerRef.current;
    if (!trigger) return;
    const rect = trigger.getBoundingClientRect();
    const pad = 12;
    const gap = 6;
    const width = Math.min(Math.max(rect.width, minWidth), window.innerWidth - pad * 2);
    let left = rect.left;
    if (left + width > window.innerWidth - pad) left = window.innerWidth - pad - width;
    if (left < pad) left = pad;

    const spaceBelow = window.innerHeight - rect.bottom - gap - pad;
    const spaceAbove = rect.top - gap - pad;
    const openUp = spaceBelow < 170 && spaceAbove > spaceBelow;

    if (openUp) {
      setPos({
        bottom: Math.round(window.innerHeight - rect.top + gap),
        left: Math.round(left),
        width: Math.round(width),
        maxHeight: Math.max(120, Math.min(maxHeightCap, Math.floor(spaceAbove))),
      });
    } else {
      setPos({
        top: Math.round(rect.bottom + gap),
        left: Math.round(left),
        width: Math.round(width),
        maxHeight: Math.max(120, Math.min(maxHeightCap, Math.floor(spaceBelow))),
      });
    }
  };

  useLayoutEffect(() => {
    if (open) updatePosition();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onDocClick = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || triggerRef.current?.contains(t)) return;
      onClose();
    };
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onResize = () => updatePosition();
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onEsc);
    window.addEventListener('resize', onResize);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onEsc);
      window.removeEventListener('resize', onResize);
    };
  }, [open, onClose]);

  if (!open) return null;

  return createPortal(
    <div
      ref={menuRef}
      className="koma-drop overflow-y-auto surface border-2 strong-border rounded-xl shadow-2xl p-1.5 space-y-1"
      style={{
        top: pos.top !== undefined ? `${pos.top}px` : 'auto',
        bottom: pos.bottom !== undefined ? `${pos.bottom}px` : 'auto',
        left: `${pos.left}px`,
        width: `${pos.width}px`,
        maxHeight: `${pos.maxHeight}px`,
      }}
    >
      {children}
    </div>,
    document.body,
  );
}

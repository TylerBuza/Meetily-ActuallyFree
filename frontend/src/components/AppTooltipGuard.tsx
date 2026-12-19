'use client';

import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { tooltipSurface } from '@/components/ui/tooltip';

type Tip = { anchor: HTMLElement; text: string };

/**
 * Browser title attributes draw the Windows tooltip. This keeps that text and
 * shows it in the same tooltip used by the rest of the app.
 */
export function AppTooltipGuard() {
  const [tip, setTip] = useState<Tip | null>(null);
  const box = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const node = box.current;
    if (!node || !tip) return;
    const { left, width, top, bottom } = tip.anchor.getBoundingClientRect();
    const x = left + (width - node.offsetWidth) / 2;
    const y = top - node.offsetHeight - 6;
    node.style.left = `${Math.max(8, Math.min(x, window.innerWidth - node.offsetWidth - 8))}px`;
    node.style.top = `${Math.max(8, Math.min(y < 8 ? bottom + 6 : y, window.innerHeight - node.offsetHeight - 8))}px`;
  }, [tip]);

  useEffect(() => {
    let showTimer = 0;
    let current: HTMLElement | null = null;
    let nativeTitle = '';

    const hide = () => {
      window.clearTimeout(showTimer);
      setTip(null);
    };

    // React may change a status or action title while it is hovered. Watch
    // just that attribute, without polling while the pointer stays still.
    const observer = new MutationObserver(() => {
      if (!current || current.getAttribute('title') === '') return;
      nativeTitle = current.title;
      current.title = '';
      hide();
    });

    const clear = () => {
      if (!current) return;
      observer.disconnect();
      if (current.getAttribute('title') === '') {
        if (nativeTitle) current.title = nativeTitle;
        else current.removeAttribute('title');
      }
      current = null;
      hide();
    };

    const onOver = (event: PointerEvent | FocusEvent) => {
      if (!(event.target instanceof Element)) return;
      const keyboard = event.type === 'focusin';
      if (keyboard && !event.target.matches(':focus-visible')) return;
      const anchor = event.target.closest<HTMLElement>('[title]');
      if (anchor === current) return;
      clear();
      if (!(anchor instanceof HTMLElement) || !anchor.title.trim()) return;
      current = anchor;
      nativeTitle = anchor.title;
      anchor.title = '';
      observer.observe(anchor, { attributes: true, attributeFilter: ['title'] });
      showTimer = window.setTimeout(() => {
        if (!anchor.isConnected || !anchor.getClientRects().length) return clear();
        const text = nativeTitle.trim();
        // Fully visible meeting names already say everything. Reserve the
        // popup for truncated labels and extra details such as shortcuts.
        const label = anchor.querySelector<HTMLElement>('.truncate') ?? anchor;
        if (label.textContent?.trim() === text && label.scrollWidth <= label.clientWidth) return;
        setTip({ anchor, text });
      }, keyboard ? 200 : 350);
    };

    const onOut = (event: PointerEvent | FocusEvent) => {
      if (!current) return;
      const next = event.relatedTarget;
      if (next instanceof Node && current.contains(next)) return;
      clear();
    };

    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hide();
    };

    document.addEventListener('pointerover', onOver);
    document.addEventListener('pointerout', onOut);
    document.addEventListener('pointerdown', hide, true);
    document.addEventListener('focusin', onOver);
    document.addEventListener('focusout', onOut);
    document.addEventListener('keydown', onKey);
    document.addEventListener('scroll', clear, true);
    window.addEventListener('resize', clear);
    window.addEventListener('blur', clear);
    return () => {
      clear();
      document.removeEventListener('pointerover', onOver);
      document.removeEventListener('pointerout', onOut);
      document.removeEventListener('pointerdown', hide, true);
      document.removeEventListener('focusin', onOver);
      document.removeEventListener('focusout', onOut);
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('scroll', clear, true);
      window.removeEventListener('resize', clear);
      window.removeEventListener('blur', clear);
    };
  }, []);

  if (!tip || typeof document === 'undefined') return null;

  return createPortal(
    <div ref={box} className="pointer-events-none fixed left-0 top-0 z-[80] w-max">
      <div role="tooltip" className={cn(tooltipSurface, 'animate-af-pop')}>
        {tip.text}
      </div>
    </div>,
    document.body,
  );
}

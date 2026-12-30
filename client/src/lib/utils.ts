import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}

/** While a menu or dialog closes: has the focus already moved to another control, such as an input the user went on to? */
export function focusMovedOn(event: Event) {
  const active = document.activeElement;
  return !!active && active !== document.body && !(event.currentTarget as Node).contains(active);
}

let pointerLast = false;
window.addEventListener('pointerdown', () => { pointerLast = true; }, true);
window.addEventListener('keydown', (event) => { if (!['Shift', 'Control', 'Alt', 'Meta'].includes(event.key)) pointerLast = false; }, true);

/** No focus ring on a control that gets the focus after a click or tap, until a key is pressed or the focus leaves. */
export function hideFocusRing(element: HTMLElement) {
  const clear = () => {
    delete element.dataset.pointerFocus;
    element.removeEventListener('blur', clear); element.removeEventListener('keydown', clear);
  };
  element.dataset.pointerFocus = 'true';
  element.addEventListener('blur', clear); element.addEventListener('keydown', clear);
}

/** Focuses a control with a focus ring only after keyboard input. Browsers disagree on the ring when a script moves the focus. */
export function focusByInput(element: HTMLElement) {
  if (pointerLast) hideFocusRing(element);
  else {
    element.dataset.keyFocus = 'true';
    element.addEventListener('blur', () => { delete element.dataset.keyFocus; }, { once: true });
  }
  element.focus({ preventScroll: true });
}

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

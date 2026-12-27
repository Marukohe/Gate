// The cat is always shown beside the name Gate, so it stays decorative. Below about 40px only its head is readable.
export function GateMark({ variant = 'head' }: { variant?: 'head' | 'full' | 'avatar' }) {
  return <span aria-hidden="true" data-variant={variant} className="gate-mark" />;
}

import { useEffect, useState } from 'react';
import { api } from '@/lib/api';

export function useGitRead<T>(url: string | null, revision: number): { value?: T; error?: string; loading: boolean } {
  const key = JSON.stringify([url, revision]);
  const [result, setResult] = useState<{ key: string; value?: T; error?: string }>();
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void api<T>(url, { signal: controller.signal }).then((value) => {
      if (!controller.signal.aborted) setResult({ key, value });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ key, error: error.message });
    });
    return () => controller.abort();
  }, [key, url]);
  return result?.key === key ? { ...result, loading: false } : { loading: url !== null };
}

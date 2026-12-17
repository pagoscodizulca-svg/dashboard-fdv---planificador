import { createClient } from '@supabase/supabase-js';

/**
 * Guardia Zero-Leak de cliente:
 * - Ningún componente del frontend debe usar llaves privilegiadas de Supabase.
 * - Rechaza de forma estricta cualquier `sb_secret_*` o JWT cuyo `role` sea
 *   `service_role`, `supabase_admin` o `postgres`.
 */
function decodeJwtRoleUnsafe(token: string): string | null {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const decoded =
      typeof atob === 'function'
        ? atob(padded)
        : Buffer.from(padded, 'base64').toString('utf8');
    const payload = JSON.parse(decoded) as { role?: unknown };
    return typeof payload?.role === 'string' ? payload.role.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

export function isForbiddenClientSupabaseKey(rawKey: string): boolean {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return false;
  if (/^sb_secret_/i.test(trimmed)) return true;
  const role = decodeJwtRoleUnsafe(trimmed);
  return role === 'service_role' || role === 'supabase_admin' || role === 'postgres';
}

// El cliente del navegador opera exclusivamente contra el backend Express (`/api/*`);
// jamás se embeben llaves de Supabase en el bundle público.
const supabaseUrl = '';
const rawClientKey = '';
const safeClientKey = isForbiddenClientSupabaseKey(rawClientKey) ? '' : rawClientKey;

export const hasValidSupabaseConfig = Boolean(supabaseUrl && safeClientKey);

export const supabase = createClient(
  supabaseUrl || 'https://placeholder.supabase.co',
  safeClientKey || 'placeholder-key'
);

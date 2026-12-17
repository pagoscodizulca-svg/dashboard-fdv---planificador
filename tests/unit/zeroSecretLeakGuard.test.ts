import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { isForbiddenClientSupabaseKey } from '../../src/lib/supabase';

function buildFakeJwt(role: string): string {
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ role, iss: 'supabase' })).toString('base64url');
  return `${h}.${p}.fake-sig`;
}

describe('Zero-Leak Security Guard (FDV Planificador)', () => {
  it('bloquea llaves sb_secret_* y JWTs con rol service_role/supabase_admin/postgres', () => {
    expect(isForbiddenClientSupabaseKey('sb_secret_1234567890abcdef')).toBe(true);
    expect(isForbiddenClientSupabaseKey(buildFakeJwt('service_role'))).toBe(true);
    expect(isForbiddenClientSupabaseKey(buildFakeJwt('supabase_admin'))).toBe(true);
    expect(isForbiddenClientSupabaseKey(buildFakeJwt('postgres'))).toBe(true);
    expect(isForbiddenClientSupabaseKey(buildFakeJwt('anon'))).toBe(false);
    expect(isForbiddenClientSupabaseKey('')).toBe(false);
  });

  it('el código frontend no lee VITE_SUPABASE_ANON_KEY ni usa trazabilidad_login directo desde navegador', () => {
    const root = process.cwd();
    const filesToCheck = [
      'src/App.tsx',
      'src/components/TrazabilidadTab.tsx',
      'src/components/CobrosOCR.tsx',
      'src/services/degustacionesService.ts',
      'src/lib/supabase.ts',
    ];
    for (const rel of filesToCheck) {
      const content = fs.readFileSync(path.join(root, rel), 'utf8');
      expect(content).not.toMatch(/import\.meta[^\n]*VITE_SUPABASE_ANON_KEY/);
      expect(content).not.toMatch(/\.from\(['"]trazabilidad_login['"]\)/);
    }

    const serverSrc = fs.readFileSync(path.join(root, 'server.ts'), 'utf8');
    expect(serverSrc).toMatch(/app\.get\(["']\/api\/trazabilidad-login["'],\s*authenticateToken/);
    expect(serverSrc).toMatch(/recordLoginTrazabilidadServer/);
  });
});

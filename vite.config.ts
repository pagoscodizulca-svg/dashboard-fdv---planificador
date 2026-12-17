import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { defineConfig, loadEnv, type Plugin } from 'vite';

function decodeJwtRoleBuildCheck(rawToken: string): string | null {
  const trimmed = String(rawToken || '').trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3) return null;
  try {
    const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
    const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as { role?: unknown };
    return typeof parsed?.role === 'string' ? parsed.role.trim().toLowerCase() : null;
  } catch {
    return null;
  }
}

function isSecretLikeValue(rawVal: string): boolean {
  const val = String(rawVal || '').trim();
  if (!val) return false;
  if (/^sb_secret_/i.test(val)) return true;
  const role = decodeJwtRoleBuildCheck(val);
  return role === 'service_role' || role === 'supabase_admin' || role === 'postgres';
}

/**
 * Guardia Zero-Leak en compilación:
 * 1. Anula en `define` cualquier variable `VITE_*` que contenga una llave secreta (`service_role`,
 *    `sb_secret_*` o cualquier secreto privado de servidor) para impedir que Render la compile al cliente.
 * 2. Escanea todos los chunks `.js` emitidos antes de escribir `dist/` y aborta el build si detecta
 *    un JWT `service_role`, `sb_secret_` o cualquier secreto privado de servidor en el bundle público.
 */
function createZeroSecretLeakGuardPlugin(mode: string): Plugin {
  const envAll = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  const serverSecretValues = [
    envAll.SUPABASE_SERVICE_ROLE_KEY,
    envAll.TRADE_SUPABASE_SERVICE_ROLE_KEY,
    envAll.TRADE_SUPABASE_JWT_SECRET,
    envAll.JWT_SECRET,
    envAll.SYNC_SECRET_TOKEN,
    envAll.GEMINI_API_KEY,
    envAll.PEDIDOS_MANUALES_SUPABASE_KEY,
  ]
    .map((v) => String(v || '').trim())
    .filter((v) => v.length >= 20);

  const sanitizedDefines: Record<string, string> = {};
  for (const [key, rawVal] of Object.entries(envAll)) {
    if (!key.startsWith('VITE_')) continue;
    const val = String(rawVal || '').trim();
    if (!val) continue;
    const matchesServerSecret = serverSecretValues.includes(val);
    if (isSecretLikeValue(val) || matchesServerSecret || /SERVICE_ROLE|SECRET/i.test(key)) {
      console.warn(
        `[SECURITY] Variable pública ${key} bloqueada en el bundle del navegador por contener credenciales privilegiadas.`
      );
      sanitizedDefines[`import.meta.env.${key}`] = '""';
    }
  }

  return {
    name: 'fdv-zero-secret-leak-guard',
    config() {
      return Object.keys(sanitizedDefines).length > 0 ? { define: sanitizedDefines } : {};
    },
    generateBundle(_options, bundle) {
      const jwtRegex = /eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g;
      for (const [fileName, output] of Object.entries(bundle)) {
        if (output.type !== 'chunk' || !fileName.endsWith('.js')) continue;
        const code = output.code || '';

        if (/sb_secret_[A-Za-z0-9_-]{12,}/i.test(code)) {
          this.error(`[SECURITY] Detectada llave sb_secret_* en chunk público ${fileName}. Build bloqueado.`);
        }

        for (const secret of serverSecretValues) {
          if (code.includes(secret)) {
            this.error(`[SECURITY] Detectado secreto de servidor incrustado en chunk público ${fileName}. Build bloqueado.`);
          }
        }

        const matches = code.match(jwtRegex) || [];
        for (const candidateJwt of matches) {
          const role = decodeJwtRoleBuildCheck(candidateJwt);
          if (role === 'service_role' || role === 'supabase_admin' || role === 'postgres') {
            this.error(
              `[SECURITY] Detectado JWT privilegiado (${role}) en chunk público ${fileName}. Build bloqueado.`
            );
          }
        }
      }
    },
  };
}

function createFdvBuildVersionPlugin(): Plugin {
  const builtAt = new Date().toISOString();
  const isoCompact = builtAt.replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const rawCommit = String(process.env.RENDER_GIT_COMMIT || process.env.GITHUB_SHA || '').trim();
  const commitShort = rawCommit.replace(/[^a-zA-Z0-9]/g, '').slice(0, 7);
  const rand = crypto.randomBytes(3).toString('hex');
  const buildId = commitShort ? `${isoCompact}-${commitShort}-${rand}` : `${isoCompact}-${rand}`;
  const payloadJson = `${JSON.stringify({ app: 'dashboard-fdv', buildId, builtAt }, null, 2)}\n`;

  let resolvedRoot = process.cwd();
  let resolvedOutDir = 'dist';

  return {
    name: 'fdv-build-version',
    config() {
      return {
        define: {
          __APP_BUILD_ID__: JSON.stringify(buildId),
          __APP_BUILT_AT__: JSON.stringify(builtAt),
        },
      };
    },
    configResolved(config) {
      resolvedRoot = config.root || process.cwd();
      resolvedOutDir = config.build?.outDir || 'dist';
    },
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const pathname = (req.url || '').split('?')[0];
        if (pathname !== '/version.json') {
          next();
          return;
        }
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, max-age=0');
        res.setHeader('Pragma', 'no-cache');
        res.setHeader('Expires', '0');
        res.end(payloadJson);
      });
    },
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: payloadJson,
      });
    },
    closeBundle: {
      order: 'post',
      sequential: true,
      handler() {
        const absOutDir = path.isAbsolute(resolvedOutDir)
          ? resolvedOutDir
          : path.resolve(resolvedRoot, resolvedOutDir);
        const swPath = path.join(absOutDir, 'sw.js');
        if (fs.existsSync(swPath)) {
          const content = fs.readFileSync(swPath, 'utf8');
          if (content.includes('__APP_BUILD_ID__')) {
            fs.writeFileSync(swPath, content.split('__APP_BUILD_ID__').join(buildId), 'utf8');
          }
        }
      },
    },
  };
}

export default defineConfig(({ mode }) => {
  return {
    plugins: [react(), tailwindcss(), createFdvBuildVersionPlugin(), createZeroSecretLeakGuardPlugin(mode)],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
      proxy: {
        '/bcv-proxy': {
          target: 'https://www.bcv.org.ve',
          changeOrigin: true,
          secure: false,
          rewrite: (p) => p.replace(/^\/bcv-proxy/, ''),
        },
      },
    },
    build: {
      target: 'es2020',
      sourcemap: false,
      reportCompressedSize: false,
      chunkSizeWarningLimit: 1500,
      rollupOptions: {
        output: {
          manualChunks: {
            'vendor-react': ['react', 'react-dom'],
            'vendor-pdf': ['jspdf', 'jspdf-autotable'],
            'vendor-firebase': ['firebase/app', 'firebase/firestore', 'firebase/auth'],
            'vendor-supabase': ['@supabase/supabase-js'],
            'vendor-icons': ['lucide-react'],
          },
        },
      },
    },
  };
});

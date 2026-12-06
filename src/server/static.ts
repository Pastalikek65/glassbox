import fs from 'node:fs';
import path from 'node:path';
import type { ServerResponse } from 'node:http';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
};

export function serveStaticAsset(
  webDistDir: string,
  pathname: string,
  res: ServerResponse,
): boolean {
  if (!fs.existsSync(webDistDir)) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html><body style="font-family:system-ui;background:#090b10;color:#e6edf3;padding:40px">
<h2>Glassbox Proxy Running</h2>
<p>Web Studio UI assets have not been built yet. Run <code>npm run build:web</code> and refresh.</p>
<p>Proxy endpoints active at <code>/v1/*</code>, <code>/v1beta/*</code>, and REST API at <code>/api/health</code>.</p>
</body></html>`);
    return true;
  }

  const resolvedRoot = path.resolve(webDistDir);
  const safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  const isRoot = safePath === '/' || safePath === '\\' || safePath === '';
  let filePath = path.resolve(resolvedRoot, isRoot ? 'index.html' : safePath.replace(/^[/\\]+/, ''));

  const insideRoot =
    filePath === resolvedRoot || filePath.startsWith(resolvedRoot + path.sep);
  if (!insideRoot || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // SPA fallback
    filePath = path.join(resolvedRoot, 'index.html');
    if (!fs.existsSync(filePath)) {
      return false;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(filePath);
  res.writeHead(200, { 'content-type': mime });
  res.end(content);
  return true;
}

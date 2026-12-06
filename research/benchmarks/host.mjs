import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css',
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.pdf': 'application/pdf',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
};

export async function serveSite(
  directory,
  entry = 'index.html',
  { offline = false } = {},
) {
  const root = await fs.realpath(
    directory instanceof URL ? fileURLToPath(directory) : directory,
  );
  const entryFile = await fs.realpath(path.join(root, entry));
  if (!entryFile.startsWith(root + path.sep))
    throw Error('Fixture entry is outside the site root');
  const htmlEntry = ['.html', '.htm'].includes(
    path.extname(entryFile).toLowerCase(),
  );
  const entryBytes = htmlEntry ? await fs.readFile(entryFile) : null;
  const entryHtml = entryBytes?.toString('utf8');
  const server = http.createServer(async (req, res) => {
    try {
      if (!['GET', 'HEAD'].includes(req.method)) {
        res.writeHead(405).end();
        return;
      }
      const pathname = decodeURIComponent(
        new URL(req.url, 'http://localhost').pathname,
      );
      const file = await fs.realpath(
        path.join(
          root,
          pathname.endsWith('/') ? pathname + 'index.html' : pathname,
        ),
      );
      if (!file.startsWith(root + path.sep)) {
        res.writeHead(404).end();
        return;
      }
      const frozen = file === entryFile ? entryBytes : null;
      const stat = frozen ? null : await fs.stat(file);
      if (stat && !stat.isFile()) {
        res.writeHead(404).end();
        return;
      }
      const size = frozen?.length ?? stat.size;
      const headers = {
        'Content-Type':
          mime[path.extname(file).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
        'Accept-Ranges': 'bytes',
        'Content-Length': size,
      };
      if (offline)
        headers['Content-Security-Policy'] =
          "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; frame-src 'self' blob:; object-src 'self' blob:; connect-src 'self'; form-action 'self'";
      let range;
      if (req.headers.range) {
        const match = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
        if (match && (match[1] || match[2])) {
          const start = match[1]
            ? Number(match[1])
            : Math.max(0, size - Number(match[2]));
          const end =
            match[1] && match[2]
              ? Math.min(size - 1, Number(match[2]))
              : size - 1;
          if (start > end || start >= size) {
            res.writeHead(416, { 'Content-Range': 'bytes */' + size }).end();
            return;
          }
          range = { start, end };
          headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
          headers['Content-Length'] = end - start + 1;
        }
      }
      res.writeHead(range ? 206 : 200, headers);
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      if (frozen) {
        res.end(range ? frozen.subarray(range.start, range.end + 1) : frozen);
        return;
      }
      const stream = createReadStream(file, range);
      stream.on('error', () => res.destroy());
      res.on('close', () => stream.destroy());
      stream.pipe(res);
    } catch {
      if (!res.headersSent) res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve, reject) =>
    server.once('error', reject).listen(0, '127.0.0.1', resolve),
  );
  const url = 'http://127.0.0.1:' + server.address().port + '/' + entry;
  const originalDocument = entryBytes?.equals(Buffer.from(entryHtml, 'utf8'))
    ? Object.freeze({ url, html: entryHtml })
    : undefined;
  return {
    url,
    originalDocument,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

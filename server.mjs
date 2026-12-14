// Tiny static server, no dependencies:  node server.mjs  ->  http://localhost:8787
// Serves the app from this folder and the example songs from "../sample files bachata".
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const SAMPLES = path.resolve(ROOT, '..', 'sample files bachata');
const PORT = Number(process.env.PORT) || 8787;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
};
const AUDIO = /\.(mp3|wav|m4a|ogg|flac|aac)$/i;

function send(res, code, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
  res.end(body);
}

function serveFile(req, res, base, rel) {
  const file = path.resolve(base, '.' + path.sep + rel);
  if (!file.startsWith(base + path.sep) && file !== base) return send(res, 403, 'Forbidden');
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, 'Not found');
    const type = TYPES[path.extname(file).toLowerCase()] || 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Cache-Control': 'no-cache' });
    fs.createReadStream(file).pipe(res);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = decodeURIComponent(url.pathname);
  if (p === '/api/samples') {
    fs.readdir(SAMPLES, (err, files) => {
      if (err) return send(res, 200, '[]', 'application/json');
      const list = files.filter((f) => AUDIO.test(f)).sort().map((f) => ({ name: f, url: 'samples/' + encodeURIComponent(f) }));
      send(res, 200, JSON.stringify(list), 'application/json');
    });
    return;
  }
  if (p.startsWith('/samples/')) return serveFile(req, res, SAMPLES, p.slice('/samples/'.length));
  serveFile(req, res, ROOT, p === '/' ? 'index.html' : p.slice(1));
}).listen(PORT, () => console.log(`Bachata counter running at http://localhost:${PORT}`));

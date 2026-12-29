// A tiny static server for demo-dist (dev and browser tests): node scripts/serve.mjs [port] [dir]
import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const port = Number(process.argv[2] ?? 4321);
const dir = process.argv[3] ?? fileURLToPath(new URL('../demo-dist', import.meta.url));
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.map': 'application/json', '.json': 'application/json', '.svg': 'image/svg+xml', '.txt': 'text/plain' };

export async function serve(root = dir, p = port) {
  const base = await realpath(root);
  const outside = (file) => {
    const path = relative(base, file);
    return isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`);
  };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      let file = resolve(base, `.${decodeURIComponent(url.pathname)}`);
      if (outside(file)) return res.writeHead(403).end();
      if ((await stat(file)).isDirectory()) file = join(file, 'index.html');
      file = await realpath(file);
      if (outside(file)) return res.writeHead(403).end();
      const bytes = await readFile(file);
      res.writeHead(200, { 'content-type': types[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(bytes);
    } catch (error) {
      if (error instanceof URIError) return res.writeHead(400).end();
      res.writeHead(404).end('not found');
    }
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(p, '127.0.0.1', () => resolve(server));
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await serve();
  console.log(`http://127.0.0.1:${port}/`);
}

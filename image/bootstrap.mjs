import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';

// The MicroVM endpoint authorizes this port. The lifecycle hook port is separate.
let agent;
let bootstrapDigest;
const server = createServer((request, response) => {
  if (request.method !== 'POST' || request.url !== '/bootstrap') {
    response.writeHead(404).end();

    return;
  }

  let body = '';
  request.setEncoding('utf8');
  request.on('data', (part) => {
    body += part;
    if (body.length > 16384) {
      request.destroy();
    }
  });
  request.on('end', () => {
    try {
      const value = JSON.parse(body);
      if (
        typeof value.hubUrl !== 'string' ||
        typeof value.joinToken !== 'string' ||
        typeof value.workspaceRoot !== 'string' ||
        typeof value.outgoingProxy !== 'string'
      ) {
        response.writeHead(400).end();

        return;
      }

      const digest = createHash('sha256').update(body).digest('hex');
      if (agent) {
        response.writeHead(digest === bootstrapDigest ? 204 : 409).end();

        return;
      }

      bootstrapDigest = digest;
      agent = spawn(process.execPath, ['/app/apps/server/dist/index.js', 'container'], {
        cwd: '/app',
        stdio: ['pipe', 'inherit', 'inherit'],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: 'production',
          PENGY_CHROME_PATH: process.env.PENGY_CHROME_PATH ?? '/usr/bin/chromium',
          PENGY_IMAGE_VERSION: process.env.PENGY_IMAGE_VERSION ?? 'dev',
          PENGY_ISOLATION: 'container',
          PENGY_CONTAINER_HUB_URL: value.hubUrl,
          PENGY_WORKSPACE_ROOT: value.workspaceRoot,
          PENGY_OUTGOING_PROXY: value.outgoingProxy
        }
      });
      agent.stdin.end(`${value.joinToken}\n`);
      agent.on('exit', (code) => process.exit(code ?? 1));
      agent.on('error', () => process.exit(1));
      response.writeHead(204).end();
    } catch {
      response.writeHead(400).end();
    }
  });
});
server.listen(8080, '0.0.0.0');

/**
 * Minimal Docker Engine API client used by the tenant runtime.
 * Portions are adapted from frozo-ai/dsh-worlds (MIT).
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

export interface DockerResponse {
  status: number;
  body: any;
  raw: Buffer;
}

export interface DockerContainerOptions {
  image: string;
  name: string;
  binds: string[];
  workdir: string;
  labels: Record<string, string>;
  memoryBytes: number;
  nanoCpus: number;
  pidsLimit: number;
  extraHosts?: string[];
  init?: boolean;
}

function unixSocketFromDockerHost(value: string | undefined): string | undefined {
  if (!value?.startsWith('unix://')) return undefined;
  return value.slice('unix://'.length);
}

export function resolveDockerSocket(configured?: string): string {
  if (configured) return path.resolve(configured);
  const candidates = [
    process.env.DOCKER_HOST_SOCKET,
    unixSocketFromDockerHost(process.env.DOCKER_HOST),
    path.join(os.homedir(), '.docker', 'run', 'docker.sock'),
    path.join(os.homedir(), '.colima', 'default', 'docker.sock'),
    '/var/run/docker.sock'
  ].filter((candidate): candidate is string => Boolean(candidate));
  return candidates.find((candidate) => fs.existsSync(candidate)) || candidates[0]!;
}

export function dockerApi(
  socketPath: string,
  method: string,
  requestPath: string,
  body?: unknown,
  options: {
    raw?: boolean;
    contentType?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
  } = {}
): Promise<DockerResponse> {
  return new Promise((resolve, reject) => {
    const payload = body === undefined
      ? undefined
      : Buffer.isBuffer(body)
        ? body
        : Buffer.from(JSON.stringify(body));
    const request = http.request({
      socketPath,
      method,
      path: requestPath,
      headers: {
        'content-type': options.contentType || 'application/json',
        ...(payload ? { 'content-length': String(payload.length) } : {}),
        ...options.headers
      }
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      response.on('end', () => {
        const raw = Buffer.concat(chunks);
        let parsed: any;
        if (!options.raw) {
          try {
            parsed = raw.length ? JSON.parse(raw.toString('utf8')) : undefined;
          } catch {
            parsed = raw.toString('utf8');
          }
        }
        resolve({ status: response.statusCode || 0, body: parsed, raw });
      });
    });
    request.on('error', reject);
    request.setTimeout(options.timeoutMs || 30_000, () => request.destroy(new Error(`Docker API ${method} ${requestPath} timed out`)));
    if (options.signal) {
      if (options.signal.aborted) request.destroy(options.signal.reason);
      else options.signal.addEventListener('abort', () => request.destroy(options.signal?.reason), { once: true });
    }
    if (payload) request.write(payload);
    request.end();
  });
}

export function demuxDockerStream(buffer: Buffer): { stdout: Buffer; stderr: Buffer; rest: Buffer } {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let offset = 0;
  while (offset + 8 <= buffer.length) {
    const type = buffer[offset];
    const size = buffer.readUInt32BE(offset + 4);
    if (offset + 8 + size > buffer.length) break;
    const payload = buffer.subarray(offset + 8, offset + 8 + size);
    if (type === 2) stderr.push(payload);
    else if (type === 1) stdout.push(payload);
    offset += 8 + size;
  }
  return {
    stdout: Buffer.concat(stdout),
    stderr: Buffer.concat(stderr),
    rest: buffer.subarray(offset)
  };
}

export function buildTar(name: string, content: string | Buffer, owner: { uid?: number; gid?: number } = {}): Buffer {
  if (Buffer.byteLength(name, 'utf8') > 100) {
    throw new Error(`tar entry name exceeds 100 UTF-8 bytes: ${name}`);
  }
  const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const header = Buffer.alloc(512);
  header.write(name, 0, 'utf8');
  header.write('000644 \0', 100);
  header.write(`${(owner.uid || 0).toString(8).padStart(6, '0')} \0`, 108);
  header.write(`${(owner.gid || 0).toString(8).padStart(6, '0')} \0`, 116);
  header.write(`${data.length.toString(8).padStart(11, '0')} `, 124);
  header.write(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, '0')} `, 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148);
  const padding = Buffer.alloc((512 - (data.length % 512)) % 512);
  return Buffer.concat([header, data, padding, Buffer.alloc(1024)]);
}

export class DockerClient {
  public readonly socketPath: string;

  public constructor(socketPath?: string) {
    this.socketPath = resolveDockerSocket(socketPath);
  }

  public async ping(): Promise<boolean> {
    const response = await dockerApi(this.socketPath, 'GET', '/_ping', undefined, { raw: true });
    return response.status === 200;
  }

  public async ensureImage(image: string): Promise<void> {
    const inspected = await dockerApi(this.socketPath, 'GET', `/images/${encodeURIComponent(image)}/json`);
    if (inspected.status === 200) return;
    if (inspected.status !== 404) throw new Error(`docker image inspect failed (${inspected.status})`);
    const pulled = await dockerApi(
      this.socketPath,
      'POST',
      `/images/create?fromImage=${encodeURIComponent(image)}`,
      undefined,
      { raw: true }
    );
    if (pulled.status !== 200) {
      throw new Error(`docker image pull failed (${pulled.status}): ${pulled.raw.toString('utf8').slice(0, 300)}`);
    }
    const failure = pulled.raw.toString('utf8').split('\n')
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return undefined; }
      })
      .find((item) => item?.error);
    if (failure?.error) throw new Error(`docker image pull failed: ${failure.error}`);
  }

  public async inspectContainer(idOrName: string): Promise<any | undefined> {
    const response = await dockerApi(this.socketPath, 'GET', `/containers/${encodeURIComponent(idOrName)}/json`);
    if (response.status === 404) return undefined;
    if (response.status !== 200) throw new Error(`docker container inspect failed (${response.status})`);
    return response.body;
  }

  public async createContainer(options: DockerContainerOptions): Promise<string> {
    const response = await dockerApi(
      this.socketPath,
      'POST',
      `/containers/create?name=${encodeURIComponent(options.name)}`,
      {
        Image: options.image,
        Cmd: ['sleep', 'infinity'],
        WorkingDir: options.workdir,
        Labels: options.labels,
        Tty: false,
        HostConfig: {
          Init: options.init !== false,
          Binds: options.binds,
          AutoRemove: false,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          Memory: options.memoryBytes,
          NanoCpus: options.nanoCpus,
          PidsLimit: options.pidsLimit
          ,...(options.extraHosts?.length ? { ExtraHosts: options.extraHosts } : {})
        }
      }
    );
    if (response.status !== 201) {
      throw new Error(`docker container create failed (${response.status}): ${JSON.stringify(response.body)}`);
    }
    return response.body.Id;
  }

  public async startContainer(id: string): Promise<void> {
    const response = await dockerApi(this.socketPath, 'POST', `/containers/${encodeURIComponent(id)}/start`);
    if (response.status !== 204 && response.status !== 304) {
      throw new Error(`docker container start failed (${response.status})`);
    }
  }

  public async stopContainer(id: string): Promise<void> {
    const response = await dockerApi(this.socketPath, 'POST', `/containers/${encodeURIComponent(id)}/stop?t=5`);
    if (response.status !== 204 && response.status !== 304) {
      throw new Error(`docker container stop failed (${response.status})`);
    }
  }

  public async removeContainer(id: string): Promise<void> {
    const response = await dockerApi(this.socketPath, 'DELETE', `/containers/${encodeURIComponent(id)}?force=true&v=true`);
    if (response.status !== 204 && response.status !== 404) {
      throw new Error(`docker container remove failed (${response.status})`);
    }
  }

  public async createExec(containerId: string, config: Record<string, unknown>): Promise<string> {
    const response = await dockerApi(this.socketPath, 'POST', `/containers/${encodeURIComponent(containerId)}/exec`, config);
    if (response.status !== 201) {
      throw new Error(`docker exec create failed (${response.status}): ${JSON.stringify(response.body)}`);
    }
    return response.body.Id;
  }

  public async inspectExec(execId: string): Promise<any> {
    const response = await dockerApi(this.socketPath, 'GET', `/exec/${encodeURIComponent(execId)}/json`);
    if (response.status !== 200) throw new Error(`docker exec inspect failed (${response.status})`);
    return response.body;
  }

  public async exec(
    containerId: string,
    argv: readonly string[],
    options: { cwd?: string; env?: string[]; user?: string } = {}
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    const execId = await this.createExec(containerId, {
      AttachStdout: true,
      AttachStderr: true,
      Cmd: [...argv],
      Env: options.env || [],
      ...(options.cwd ? { WorkingDir: options.cwd } : {}),
      ...(options.user ? { User: options.user } : {})
    });
    const started = await dockerApi(
      this.socketPath,
      'POST',
      `/exec/${encodeURIComponent(execId)}/start`,
      { Detach: false, Tty: false },
      { raw: true }
    );
    if (started.status !== 200) throw new Error(`docker exec start failed (${started.status})`);
    const output = demuxDockerStream(started.raw);
    const info = await this.inspectExec(execId);
    return {
      stdout: output.stdout.toString('utf8'),
      stderr: output.stderr.toString('utf8'),
      exitCode: info?.ExitCode ?? null
    };
  }

  public async putArchive(containerId: string, directory: string, archive: Buffer): Promise<void> {
    const response = await dockerApi(
      this.socketPath,
      'PUT',
      `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(directory)}`,
      archive,
      { raw: true, contentType: 'application/x-tar' }
    );
    if (response.status !== 200) {
      throw new Error(`docker archive upload failed (${response.status}): ${response.raw.toString('utf8').slice(0, 300)}`);
    }
  }

  public async putFile(containerId: string, directory: string, name: string, content: Buffer, owner: { uid?: number; gid?: number } = {}): Promise<void> {
    await this.putArchive(containerId, directory, buildTar(name, content, owner));
  }
}

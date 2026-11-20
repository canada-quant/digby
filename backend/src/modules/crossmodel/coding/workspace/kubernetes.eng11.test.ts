/**
 * ENG-11 / SEC-9 — the kubernetes target against a FAKE cluster: a local HTTP
 * server that answers the handful of API calls the target makes (PVC,
 * NetworkPolicy, Pod, RuntimeClass) and serves pods/exec over a real websocket
 * speaking v4.channel.k8s.io. The "pod" runs each exec with local bash in a
 * directory standing in for the PVC (paths rewritten as the mount would), so
 * the sync and the commands run for real. No cluster, no CNI: NetworkPolicy
 * ENFORCEMENT and RuntimeClass behaviour are not exercised here.
 */

import { spawn } from 'child_process';
import { promises as fs } from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { AddressInfo } from 'net';
import { WebSocketServer, WebSocket } from 'ws';
import { buildDenyAllNetworkPolicy, buildPod, buildPvc, k8sNames, KubernetesWorkspace, validateKubernetesConfig } from './kubernetes';
import { connectionFromKubeconfig, validateApiServer } from './k8s-client';
import { decodeFrame, encodeStdinFrame, exitFromStatus, k8sExec, K8S_EXEC_PROTOCOL, execUrl } from './k8s-exec';
import { forgetTreeSyncState } from './tree-sync';

const SID = '9a8b7c6d-1111-4222-8333-444455556666';
const NS = 'digby';

interface Fake {
  url: string;
  log: Array<{ method: string; path: string; body?: any }>;
  pods: Map<string, any>; pvcs: Map<string, any>; netpols: Map<string, any>;
  runtimeClasses: Set<string>;
  execAuth: string[];
  close: () => Promise<void>;
}

async function fakeCluster(opts: { podDir: string; worktree: string; token: string }): Promise<Fake> {
  const pods = new Map<string, any>(); const pvcs = new Map<string, any>(); const netpols = new Map<string, any>();
  const runtimeClasses = new Set<string>();
  const log: Fake['log'] = [];
  const execAuth: string[] = [];
  const reply = (res: http.ServerResponse, status: number, body: any) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  const coll = (kind: string) => (kind === 'pods' ? pods : kind === 'persistentvolumeclaims' ? pvcs : netpols);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
      const u = new URL(req.url!, 'http://x');
      log.push({ method: req.method!, path: u.pathname, body });
      if (req.headers.authorization !== `Bearer ${opts.token}`) return reply(res, 401, { message: 'Unauthorized' });
      let m = /^\/apis\/node\.k8s\.io\/v1\/runtimeclasses\/([^/]+)$/.exec(u.pathname);
      if (m) return runtimeClasses.has(m[1]) ? reply(res, 200, { metadata: { name: m[1] } }) : reply(res, 404, { message: 'not found' });
      m = /^\/(?:api\/v1|apis\/networking\.k8s\.io\/v1)\/namespaces\/([^/]+)\/(pods|persistentvolumeclaims|networkpolicies)(?:\/([^/]+))?$/.exec(u.pathname);
      if (!m) return reply(res, 404, { message: 'no route' });
      const [, , kind, name] = m;
      const c = coll(kind);
      if (req.method === 'GET' && !name) return reply(res, 200, { items: [...c.values()] });
      if (req.method === 'GET') return c.has(name) ? reply(res, 200, c.get(name)) : reply(res, 404, { message: 'not found' });
      if (req.method === 'POST') {
        const obj = { ...body };
        if (kind === 'pods') obj.status = { phase: 'Running', containerStatuses: [{ name: 'workspace', ready: true }] };
        c.set(obj.metadata.name, obj);
        return reply(res, 201, obj);
      }
      if (req.method === 'DELETE') { const had = c.delete(name); return reply(res, had ? 200 : 404, {}); }
      return reply(res, 405, {});
    });
  });
  const wss = new WebSocketServer({ noServer: true, handleProtocols: (protocols) => (protocols.has(K8S_EXEC_PROTOCOL) ? K8S_EXEC_PROTOCOL : false) });
  server.on('upgrade', (req, socket, head) => {
    execAuth.push(String(req.headers.authorization));
    if (!/\/pods\/[^/]+\/exec$/.test(new URL(req.url!, 'http://x').pathname) || req.headers.authorization !== `Bearer ${opts.token}`) { socket.destroy(); return; }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const u = new URL(req.url!, 'http://x');
      const command = u.searchParams.getAll('command');
      ws.send(Buffer.from([1])); ws.send(Buffer.from([2])); // the empty per-stream frames real servers send
      const child = spawn(command[0], command.slice(1), { cwd: opts.podDir, stdio: ['pipe', 'pipe', 'pipe'] });
      // emulate the PVC mounted at the worktree path: rewrite the framed script once
      let pending = Buffer.alloc(0); let headerDone = false;
      ws.on('message', (data: Buffer) => {
        const f = decodeFrame(data);
        if (!f || f.channel !== 0) return;
        if (headerDone) { child.stdin.write(f.payload); return; }
        pending = Buffer.concat([pending, f.payload]);
        if (pending.length < 10) return;
        const len = Number(pending.subarray(0, 10).toString());
        if (pending.length < 10 + len) return;
        const script = pending.subarray(10, 10 + len).toString().split(opts.worktree).join(opts.podDir);
        const s = Buffer.from(script);
        child.stdin.write(Buffer.concat([Buffer.from(String(s.length).padStart(10, '0')), s, pending.subarray(10 + len)]));
        headerDone = true;
      });
      child.stdout.on('data', (b: Buffer) => ws.send(Buffer.concat([Buffer.from([1]), b])));
      child.stderr.on('data', (b: Buffer) => ws.send(Buffer.concat([Buffer.from([2]), b])));
      child.on('close', (code) => {
        const status = code === 0 ? { metadata: {}, status: 'Success' } : { metadata: {}, status: 'Failure', reason: 'NonZeroExitCode', details: { causes: [{ reason: 'ExitCode', message: String(code) }] } };
        ws.send(Buffer.concat([Buffer.from([3]), Buffer.from(JSON.stringify(status))]), () => ws.close());
      });
      ws.on('close', () => { try { child.kill(); } catch { /* */ } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url, log, pods, pvcs, netpols, runtimeClasses, execAuth,
    close: () => new Promise((r) => { wss.close(); server.close(() => r()); server.closeAllConnections?.(); }),
  };
}

const CONFIG = { auth: 'token' as const, apiServer: 'http://127.0.0.1:1', namespace: NS, image: 'node:20', storageSize: '10Gi', gpus: 2, podMaxAgeHours: 12 };

describe('manifests', () => {
  const wt = '/app/coding-workspaces/worktrees/s1';
  it('pod: runtimeClassName, PVC at the worktree path, non-root, no caps, no SA token, max age, GPUs, posture annotation', () => {
    const pod = buildPod({ sessionId: SID, namespace: NS, worktree: wt, network: 'off', runtime: 'gvisor', config: CONFIG });
    expect(pod.spec.runtimeClassName).toBe('gvisor');
    expect(pod.spec.automountServiceAccountToken).toBe(false);
    expect(pod.spec.enableServiceLinks).toBe(false);
    expect(pod.spec.activeDeadlineSeconds).toBe(12 * 3600);
    expect(pod.spec.securityContext).toEqual({ runAsNonRoot: true, runAsUser: 1001, runAsGroup: 1001, fsGroup: 1001, seccompProfile: { type: 'RuntimeDefault' } });
    const c = pod.spec.containers[0];
    expect(c.securityContext).toMatchObject({ allowPrivilegeEscalation: false, privileged: false, capabilities: { drop: ['ALL'] } });
    expect(c.volumeMounts).toEqual([{ name: 'worktree', mountPath: wt }]);
    expect(c.workingDir).toBe(wt);
    expect(c.resources.limits['nvidia.com/gpu']).toBe('2');
    expect(pod.spec.volumes).toEqual([{ name: 'worktree', persistentVolumeClaim: { claimName: k8sNames(SID).pvc } }]);
    expect(pod.metadata.annotations['digby.dev/isolation']).toBe('net=off;rt=gvisor');
    expect(pod.metadata.labels['digby.dev/session']).toBe(SID);
    expect(buildPod({ sessionId: SID, namespace: NS, worktree: wt, network: 'on', runtime: null, config: CONFIG }).spec.runtimeClassName).toBeUndefined();
  });
  it('network-off policy denies all ingress and egress for exactly the session pod', () => {
    const np = buildDenyAllNetworkPolicy({ sessionId: SID, namespace: NS });
    expect(np).toMatchObject({ apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy' });
    expect(np.spec).toEqual({ podSelector: { matchLabels: { 'digby.dev/session': SID } }, policyTypes: ['Ingress', 'Egress'], ingress: [], egress: [] });
  });
  it('PVC', () => {
    expect(buildPvc({ sessionId: SID, namespace: NS, storageClass: 'fast-ssd', storageSize: '50Gi' }).spec).toEqual({ accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '50Gi' } }, storageClassName: 'fast-ssd' });
  });
  it('validates the config and the API server', () => {
    expect(validateKubernetesConfig({ ...CONFIG, namespace: 'a;b' }).join()).toContain('namespace');
    expect(validateKubernetesConfig({ ...CONFIG, runAsUser: 0 }).join()).toContain('never root');
    expect(validateKubernetesConfig({ ...CONFIG, nodeSelector: { 'gpu': 'b300;x' } }).join()).toContain('node selector');
    expect(validateApiServer('http://10.0.0.1:6443')).toMatch(/must be https/);
    expect(validateApiServer('http://127.0.0.1:8001')).toBeNull();
    expect(validateApiServer('https://user:pw@k8s:6443')).toMatch(/credentials/);
  });
  it('reads a JSON kubeconfig and refuses YAML / insecure / exec credentials', () => {
    const kc = { 'current-context': 'c', contexts: [{ name: 'c', context: { cluster: 'k', user: 'u', namespace: 'ns1' } }], clusters: [{ name: 'k', cluster: { server: 'https://k8s:6443', 'certificate-authority-data': Buffer.from('CA').toString('base64') } }], users: [{ name: 'u', user: { token: 'tkn' } }] };
    expect(connectionFromKubeconfig(JSON.stringify(kc))).toEqual({ server: 'https://k8s:6443', ca: 'CA', token: 'tkn', cert: undefined, key: undefined, namespace: 'ns1' });
    expect(() => connectionFromKubeconfig('apiVersion: v1\nkind: Config')).toThrow(/JSON form/);
    kc.clusters[0].cluster = { ...kc.clusters[0].cluster, 'insecure-skip-tls-verify': true } as any;
    expect(() => connectionFromKubeconfig(JSON.stringify(kc))).toThrow(/insecure/);
  });
});

describe('v4.channel.k8s.io framing', () => {
  it('encodes stdin, decodes channels, maps the Status to an exit code', () => {
    expect([...encodeStdinFrame(Buffer.from('hi'))]).toEqual([0, 0x68, 0x69]);
    expect(decodeFrame(Buffer.from([2, 0x41]))).toEqual({ channel: 2, payload: Buffer.from('A') });
    expect(exitFromStatus('{"status":"Success"}')).toEqual({ code: 0 });
    expect(exitFromStatus('{"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"7"}]}}')).toEqual({ code: 7 });
    expect(exitFromStatus('{"status":"Failure","reason":"InternalError","message":"container not found"}')).toEqual({ error: 'container not found' });
    expect(execUrl('https://k8s:6443', 'ns', 'p', 'workspace', ['bash', '-c', 'a b'], true)).toBe('wss://k8s:6443/api/v1/namespaces/ns/pods/p/exec?container=workspace&stdout=true&stderr=true&stdin=true&command=bash&command=-c&command=a+b');
  });

  it('runs an exec against a websocket server: subprotocol, bearer, stdin frames, stdout/stderr, exit code', async () => {
    const seen: { proto?: string; auth?: string; stdin: Buffer[] } = { stdin: [] };
    const server = http.createServer();
    const wss = new WebSocketServer({ server, handleProtocols: (p) => (p.has(K8S_EXEC_PROTOCOL) ? K8S_EXEC_PROTOCOL : false) });
    wss.on('connection', (ws: WebSocket, req) => {
      seen.proto = ws.protocol; seen.auth = String(req.headers.authorization);
      ws.on('message', (d: Buffer) => {
        const f = decodeFrame(d)!;
        seen.stdin.push(f.payload);
        if (Buffer.concat(seen.stdin).toString() === 'ping') {
          ws.send(Buffer.concat([Buffer.from([1]), Buffer.from('out\n')]));
          ws.send(Buffer.concat([Buffer.from([2]), Buffer.from('err\n')]));
          ws.send(Buffer.concat([Buffer.from([3]), Buffer.from('{"status":"Failure","reason":"NonZeroExitCode","details":{"causes":[{"reason":"ExitCode","message":"3"}]}}')]), () => ws.close());
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const r = await k8sExec({ server: url, token: 'sekrit' }, { namespace: 'ns', pod: 'p', container: 'workspace' }, ['bash', '-c', 'x'], Buffer.from('ping'), { timeoutMs: 5000 });
    expect(seen.proto).toBe('v4.channel.k8s.io');
    expect(seen.auth).toBe('Bearer sekrit');
    expect(r).toMatchObject({ code: 3, timedOut: false });
    expect(r.stdout.toString()).toBe('out\n');
    expect(r.stderr.toString()).toBe('err\n');
    expect(r.transportError).toBeUndefined();
    await new Promise<void>((res) => { wss.close(); server.close(() => res()); });
  });
});

describe('KubernetesWorkspace against a fake cluster', () => {
  let tmp: string; let worktree: string; let podDir: string; let fake: Fake;
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'eng11-k8s-'));
    worktree = path.join(tmp, 'wt'); podDir = path.join(tmp, 'pvc');
    await fs.mkdir(worktree); await fs.mkdir(podDir);
    await fs.writeFile(path.join(worktree, 'main.py'), 'print("hi")\n');
    fake = await fakeCluster({ podDir, worktree, token: 'sa-token' });
    forgetTreeSyncState(`k8s:k1:${SID}`);
  });
  afterEach(async () => { await fake.close(); await fs.rm(tmp, { recursive: true, force: true }); });
  const make = (network: 'on' | 'off', runtime: string | null) => new KubernetesWorkspace({
    sessionId: SID, worktree, targetId: 'k1', config: { ...CONFIG, apiServer: fake.url }, secrets: { token: 'sa-token' },
    spec: { kind: 'kubernetes', targetId: 'k1', targetName: 'Cluster', network, runtime },
    connection: { server: fake.url, token: 'sa-token' }, readyTimeoutMs: 2000, pollMs: 5,
  });

  it('network-off: PVC, then the deny-all NetworkPolicy BEFORE the pod; commands run in the pod and their output syncs back', async () => {
    fake.runtimeClasses.add('gvisor');
    const ws = make('off', 'gvisor');
    const ok = await ws.ensure();
    expect(ws.unavailableReason()).toBeNull();
    expect(ok).toBe(true);
    const posts = fake.log.filter((l) => l.method === 'POST').map((l) => l.path.split('/').slice(-1)[0]);
    expect(posts).toEqual(['persistentvolumeclaims', 'networkpolicies', 'pods']);
    const pod = fake.pods.get(k8sNames(SID).pod);
    expect(pod.spec.runtimeClassName).toBe('gvisor');
    expect(fake.netpols.get(k8sNames(SID).netpol).spec.policyTypes).toEqual(['Ingress', 'Egress']);
    expect(ws.capabilities()).toMatchObject({ networkOff: 'enforced', network: 'off', runtime: 'gvisor', pathParity: true });
    expect(await fs.readFile(path.join(podDir, 'main.py'), 'utf8')).toBe('print("hi")\n');
    const r = await ws.exec('echo "from the pod" > out.txt && cat main.py');
    expect(r.stdout).toBe('print("hi")\n');
    expect(await fs.readFile(path.join(worktree, 'out.txt'), 'utf8')).toBe('from the pod\n');
    const f = await ws.exec('exit 4');
    expect(f.stderr).toBe('\n[exit: 4]');
    expect(new Set(fake.execAuth)).toEqual(new Set(['Bearer sa-token']));
    expect(ws.environmentNote()).toContain('NETWORK ACCESS IS OFF');
  });

  it('a missing RuntimeClass refuses — no pod is created', async () => {
    const ws = make('on', 'kata');
    expect(await ws.ensure()).toBe(false);
    expect(ws.unavailableReason()).toMatch(/RuntimeClass "kata" does not exist in the cluster — refusing/);
    expect(fake.pods.size).toBe(0);
  });

  it('a pod with another posture is replaced; network on removes the session NetworkPolicy', async () => {
    fake.pods.set(k8sNames(SID).pod, { metadata: { name: k8sNames(SID).pod, annotations: { 'digby.dev/isolation': 'net=off;rt=' } }, status: { phase: 'Running', containerStatuses: [{ name: 'workspace', ready: true }] } });
    const ws = make('on', null);
    expect(await ws.ensure()).toBe(true);
    const methods = fake.log.map((l) => `${l.method} ${l.path.split('/').slice(-2).join('/')}`);
    expect(methods).toContain(`DELETE networkpolicies/${k8sNames(SID).netpol}`);
    const del = methods.indexOf(`DELETE pods/${k8sNames(SID).pod}`);
    const post = methods.indexOf(`POST ${NS}/pods`);
    expect(del).toBeGreaterThanOrEqual(0);
    expect(post).toBeGreaterThan(del);
    expect(fake.pods.get(k8sNames(SID).pod).metadata.annotations['digby.dev/isolation']).toBe('net=on;rt=');
  });

  it('declares network-off unsupported when the admin says the CNI does not enforce NetworkPolicy — and refuses', async () => {
    const ws = new KubernetesWorkspace({
      sessionId: SID, worktree, targetId: 'k1', config: { ...CONFIG, apiServer: fake.url, networkPolicyEnforced: false }, secrets: {},
      spec: { kind: 'kubernetes', targetId: 'k1', targetName: 'Cluster', network: 'off', runtime: null },
      connection: { server: fake.url, token: 'sa-token' },
    });
    expect(await ws.ensure()).toBe(false);
    expect(ws.unavailableReason()).toMatch(/cannot enforce network-off/);
    expect(fake.log).toHaveLength(0);
  });
});

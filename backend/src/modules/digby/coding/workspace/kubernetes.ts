/**
 * ENG-11 — the `kubernetes` workspace target: one pod per session, created
 * through the Kubernetes API (k8s-client.ts, no client library), commands run
 * with pods/exec over the v4.channel.k8s.io websocket (k8s-exec.ts).
 *
 *   PersistentVolumeClaim  digby-ws-<sid12>       the session checkout (survives pod restarts)
 *   NetworkPolicy          digby-ws-<sid12>-deny  SEC-9 network-off: deny ALL ingress + egress
 *                                                  for the session's pod — created BEFORE the
 *                                                  pod, so there is no window with network
 *   Pod                    digby-ws-<sid12>       `sleep infinity`, the PVC mounted AT THE HOST
 *                                                  WORKTREE PATH (path parity), non-root uid,
 *                                                  all capabilities dropped, no privilege
 *                                                  escalation, RuntimeDefault seccomp, no
 *                                                  service-account token, runtimeClassName
 *                                                  for gVisor / Kata, activeDeadlineSeconds
 *                                                  (a pod never outlives its max age)
 *
 * A configured runtimeClassName must exist (GET node.k8s.io RuntimeClass) or
 * the run is refused — never a silent fallback to the default runtime. A pod
 * whose posture annotation differs from the session's policy is replaced.
 * NetworkPolicy is enforced by the cluster's CNI: the admin states on the
 * target whether the CNI enforces it (networkPolicyEnforced); when it does
 * not, the target declares network-off unsupported and a network-off session
 * refuses to run there.
 */

import {
  connectionFromKubeconfig, inClusterConnection, k8sErrorText, k8sRequester, validateApiServer,
  type K8sConnection, type K8sRequester, type KubernetesSecrets,
} from './k8s-client';
import { k8sExec, k8sInteractive } from './k8s-exec';
import { HEADER_READER, SyncedRemoteWorkspace, frameScript, type RemoteRunOptions, type RemoteRunResult, type RemoteTransport, type RemoteWorkspaceBaseOptions } from './remote-base';
import { isolationSignature } from './isolation';
import { IMAGE_RE, K8S_NAME_RE, RUNTIME_NAME_RE } from './shell-quote';
import type { InteractiveSpawnRequest, InteractiveSpawnResult } from './types';

export interface KubernetesTargetConfig {
  /** 'in-cluster' = Digby's own service account; 'token' = apiServer + bearer token (+ CA); 'kubeconfig' = a JSON kubeconfig secret. */
  auth: 'in-cluster' | 'token' | 'kubeconfig';
  apiServer?: string;
  namespace: string;
  image?: string;
  storageClass?: string;
  storageSize?: string;
  cpu?: string;
  memory?: string;
  /** nvidia.com/gpu limit. */
  gpus?: number;
  nodeSelector?: Record<string, string>;
  tolerations?: Array<{ key?: string; operator?: string; value?: string; effect?: string }>;
  runAsUser?: number;
  /** The cluster's CNI enforces NetworkPolicy (Calico, Cilium, …). Default true. */
  networkPolicyEnforced?: boolean;
  podMaxAgeHours?: number;
  maxFileMb?: number;
  maxTotalMb?: number;
  forwardCredentials?: boolean;
}

const QTY_RE = /^\d+(\.\d+)?(m|Ki|Mi|Gi|Ti|k|M|G|T)?$/;
const LABEL_KEY_RE = /^([a-z0-9.-]{1,253}\/)?[A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?$/;
const LABEL_VAL_RE = /^([A-Za-z0-9]([A-Za-z0-9._-]{0,61}[A-Za-z0-9])?)?$/;

export function validateKubernetesConfig(c: Partial<KubernetesTargetConfig>): string[] {
  const errs: string[] = [];
  if (!['in-cluster', 'token', 'kubeconfig'].includes(String(c.auth))) errs.push('auth must be in-cluster, token or kubeconfig');
  if (c.auth === 'token') { const bad = validateApiServer(c.apiServer); if (bad) errs.push(bad); }
  if (!c.namespace || !K8S_NAME_RE.test(c.namespace)) errs.push('namespace must be a DNS label');
  if (c.image && !IMAGE_RE.test(c.image)) errs.push('image is not a valid image reference');
  if (c.storageClass && !K8S_NAME_RE.test(c.storageClass)) errs.push('storage class must be a DNS label');
  for (const [k, v] of [['storageSize', c.storageSize], ['cpu', c.cpu], ['memory', c.memory]] as const) if (v && !QTY_RE.test(v)) errs.push(`${k} is not a Kubernetes quantity`);
  if (c.gpus !== undefined && !(Number.isInteger(c.gpus) && c.gpus >= 0 && c.gpus <= 64)) errs.push('gpus must be 0–64');
  if (c.runAsUser !== undefined && !(Number.isInteger(c.runAsUser) && c.runAsUser > 0)) errs.push('runAsUser must be a positive uid (never root)');
  for (const [k, v] of Object.entries(c.nodeSelector || {})) if (!LABEL_KEY_RE.test(k) || !LABEL_VAL_RE.test(String(v))) errs.push(`node selector ${k} is not a valid label`);
  if (c.podMaxAgeHours !== undefined && !(c.podMaxAgeHours > 0 && c.podMaxAgeHours <= 24 * 30)) errs.push('pod max age must be 1–720 hours');
  return errs;
}

export function k8sNames(sessionId: string): { pod: string; pvc: string; netpol: string } {
  const base = `digby-ws-${sessionId.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 12).replace(/-+$/, '')}`;
  return { pod: base, pvc: base, netpol: `${base}-deny` };
}

export const K8S_CONTAINER = 'workspace';
export const K8S_POSTURE_ANNOTATION = 'digby.dev/isolation';

function labels(sessionId: string): Record<string, string> {
  return { 'app.kubernetes.io/managed-by': 'digby', 'digby.dev/workspace': 'session', 'digby.dev/session': sessionId };
}

/** The PVC manifest. Pure. */
export function buildPvc(o: { sessionId: string; namespace: string; storageClass?: string; storageSize?: string }): any {
  const n = k8sNames(o.sessionId);
  return {
    apiVersion: 'v1', kind: 'PersistentVolumeClaim',
    metadata: { name: n.pvc, namespace: o.namespace, labels: labels(o.sessionId) },
    spec: {
      accessModes: ['ReadWriteOnce'],
      resources: { requests: { storage: o.storageSize || '20Gi' } },
      ...(o.storageClass ? { storageClassName: o.storageClass } : {}),
    },
  };
}

/** The deny-all NetworkPolicy for network-off (no ingress, no egress — not even DNS). Pure. */
export function buildDenyAllNetworkPolicy(o: { sessionId: string; namespace: string }): any {
  const n = k8sNames(o.sessionId);
  return {
    apiVersion: 'networking.k8s.io/v1', kind: 'NetworkPolicy',
    metadata: { name: n.netpol, namespace: o.namespace, labels: labels(o.sessionId) },
    spec: {
      podSelector: { matchLabels: { 'digby.dev/session': o.sessionId } },
      policyTypes: ['Ingress', 'Egress'],
      ingress: [],
      egress: [],
    },
  };
}

/** The session pod manifest. Pure. */
export function buildPod(o: {
  sessionId: string; namespace: string; worktree: string; network: 'on' | 'off'; runtime: string | null;
  config: KubernetesTargetConfig;
}): any {
  const n = k8sNames(o.sessionId);
  const c = o.config;
  const uid = c.runAsUser ?? 1001;
  const resources = {
    requests: { cpu: c.cpu || '1', memory: c.memory || '4Gi' },
    limits: { cpu: c.cpu || '1', memory: c.memory || '4Gi', ...(c.gpus ? { 'nvidia.com/gpu': String(c.gpus) } : {}) },
  };
  return {
    apiVersion: 'v1', kind: 'Pod',
    metadata: {
      name: n.pod, namespace: o.namespace, labels: labels(o.sessionId),
      annotations: { [K8S_POSTURE_ANNOTATION]: isolationSignature({ network: o.network, runtime: o.runtime }) },
    },
    spec: {
      ...(o.runtime ? { runtimeClassName: o.runtime } : {}),
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      restartPolicy: 'Never',
      terminationGracePeriodSeconds: 5,
      activeDeadlineSeconds: Math.round((c.podMaxAgeHours ?? 24) * 3600),
      securityContext: { runAsNonRoot: true, runAsUser: uid, runAsGroup: uid, fsGroup: uid, seccompProfile: { type: 'RuntimeDefault' } },
      ...(c.nodeSelector && Object.keys(c.nodeSelector).length ? { nodeSelector: c.nodeSelector } : {}),
      ...(c.tolerations && c.tolerations.length ? { tolerations: c.tolerations } : {}),
      containers: [{
        name: K8S_CONTAINER,
        image: c.image || 'node:24',
        command: ['sleep', 'infinity'],
        workingDir: o.worktree,
        env: [{ name: 'HOME', value: '/tmp' }],
        securityContext: { allowPrivilegeEscalation: false, privileged: false, readOnlyRootFilesystem: false, capabilities: { drop: ['ALL'] } },
        resources,
        volumeMounts: [{ name: 'worktree', mountPath: o.worktree }],
      }],
      volumes: [{ name: 'worktree', persistentVolumeClaim: { claimName: n.pvc } }],
    },
  };
}

export interface KubernetesWorkspaceOptions extends Omit<RemoteWorkspaceBaseOptions, 'location'> {
  targetId: string;
  config: KubernetesTargetConfig;
  secrets: KubernetesSecrets;
  /** Test seams. */
  connection?: K8sConnection;
  readyTimeoutMs?: number;
  pollMs?: number;
}

export async function resolveK8sConnection(config: KubernetesTargetConfig, secrets: KubernetesSecrets): Promise<K8sConnection> {
  if (config.auth === 'in-cluster') return inClusterConnection();
  if (config.auth === 'kubeconfig') {
    if (!secrets.kubeconfig) throw new Error('the target has no kubeconfig');
    return connectionFromKubeconfig(secrets.kubeconfig);
  }
  const bad = validateApiServer(config.apiServer);
  if (bad) throw new Error(bad);
  return { server: config.apiServer!, token: secrets.token, ca: secrets.caCert, cert: secrets.clientCert, key: secrets.clientKey };
}

class K8sTransport implements RemoteTransport {
  constructor(private readonly conn: K8sConnection, private readonly t: { namespace: string; pod: string; container: string }) {}
  async run(script: string, data: Buffer | null, opts: RemoteRunOptions): Promise<RemoteRunResult> {
    return k8sExec(this.conn, this.t, ['bash', '-c', HEADER_READER], frameScript(script, data), opts);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class KubernetesWorkspace extends SyncedRemoteWorkspace {
  readonly kind = 'kubernetes' as const;
  private conn: K8sConnection | null = null;
  private req: K8sRequester | null = null;
  private readonly names: ReturnType<typeof k8sNames>;

  constructor(private readonly o: KubernetesWorkspaceOptions) {
    super({
      ...o, location: `kubernetes namespace ${o.config.namespace}, pod ${k8sNames(o.sessionId).pod}`,
      maxFileMb: o.config.maxFileMb, maxTotalMb: o.config.maxTotalMb, forwardCredentials: o.config.forwardCredentials === true,
    });
    this.names = k8sNames(o.sessionId);
  }

  private get ns(): string { return this.o.config.namespace; }
  protected remoteDir(): string { return this.worktree; }
  protected commandDir(): string { return this.worktree; }
  protected networkOffSupport(): 'enforced' | 'unsupported' { return this.o.config.networkPolicyEnforced === false ? 'unsupported' : 'enforced'; }
  protected interactiveSupported(): boolean { return true; }
  protected syncKey(): string { return `k8s:${this.o.targetId}:${this.sessionId}`; }
  protected transport(): RemoteTransport {
    if (!this.conn) throw new Error('not connected');
    return new K8sTransport(this.conn, { namespace: this.ns, pod: this.names.pod, container: K8S_CONTAINER });
  }

  private async api(method: string, p: string, body?: unknown) { return this.req!(method, p, body); }

  protected async connect(): Promise<string | null> {
    const errs = validateKubernetesConfig(this.o.config);
    if (errs.length) return `the kubernetes target is misconfigured: ${errs.join('; ')}`;
    if (this.runtime && !RUNTIME_NAME_RE.test(this.runtime)) return `"${this.runtime}" is not a valid RuntimeClass name`;
    try {
      this.conn = this.o.connection ?? await resolveK8sConnection(this.o.config, this.o.secrets);
      this.req = k8sRequester(this.conn);
    } catch (err: any) { return `the Kubernetes credentials could not be used: ${String(err?.message ?? err).slice(0, 240)}`; }
    const ns = encodeURIComponent(this.ns);
    // SEC-9 runtime: the RuntimeClass must exist — never fall back to the default runtime.
    if (this.runtime) {
      const rc = await this.api('GET', `/apis/node.k8s.io/v1/runtimeclasses/${encodeURIComponent(this.runtime)}`);
      if (rc.status === 404) return `the RuntimeClass "${this.runtime}" does not exist in the cluster — refusing to start the session pod rather than fall back to the default runtime. Install it (gVisor / Kata) or change the target's runtime.`;
      if (rc.status >= 300) return `could not check the RuntimeClass "${this.runtime}" (${k8sErrorText(rc)})`;
    }
    // PVC (the checkout).
    const pvc = await this.api('GET', `/api/v1/namespaces/${ns}/persistentvolumeclaims/${this.names.pvc}`);
    if (pvc.status === 404) {
      const c = await this.api('POST', `/api/v1/namespaces/${ns}/persistentvolumeclaims`, buildPvc({ sessionId: this.sessionId, namespace: this.ns, storageClass: this.o.config.storageClass, storageSize: this.o.config.storageSize }));
      if (c.status >= 300 && c.status !== 409) return `could not create the session volume (${k8sErrorText(c)})`;
    } else if (pvc.status >= 300) return `could not read the session volume (${k8sErrorText(pvc)})`;
    // NetworkPolicy BEFORE the pod.
    const npPath = `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies`;
    if (this.network === 'off') {
      const np = await this.api('GET', `${npPath}/${this.names.netpol}`);
      if (np.status === 404) {
        const c = await this.api('POST', npPath, buildDenyAllNetworkPolicy({ sessionId: this.sessionId, namespace: this.ns }));
        if (c.status >= 300 && c.status !== 409) return `could not create the network-off NetworkPolicy (${k8sErrorText(c)}) — refusing to start the pod with the network on`;
      } else if (np.status >= 300) return `could not read the network-off NetworkPolicy (${k8sErrorText(np)})`;
    } else {
      await this.api('DELETE', `${npPath}/${this.names.netpol}`).catch(() => undefined);
    }
    // Pod (replace when its posture differs or it stopped).
    const podPath = `/api/v1/namespaces/${ns}/pods`;
    const sig = isolationSignature({ network: this.network, runtime: this.runtime });
    let pod = await this.api('GET', `${podPath}/${this.names.pod}`);
    if (pod.status < 300) {
      const phase = pod.json?.status?.phase;
      const posture = pod.json?.metadata?.annotations?.[K8S_POSTURE_ANNOTATION];
      if (posture !== sig || phase === 'Failed' || phase === 'Succeeded' || pod.json?.metadata?.deletionTimestamp) {
        await this.api('DELETE', `${podPath}/${this.names.pod}`, { gracePeriodSeconds: 0 });
        const until = Date.now() + (this.o.readyTimeoutMs ?? 120_000);
        while (Date.now() < until) {
          const g = await this.api('GET', `${podPath}/${this.names.pod}`);
          if (g.status === 404) break;
          await sleep(this.o.pollMs ?? 1000);
        }
        pod = { status: 404, json: null, text: '' };
      }
    }
    if (pod.status === 404) {
      const c = await this.api('POST', podPath, buildPod({ sessionId: this.sessionId, namespace: this.ns, worktree: this.worktree, network: this.network, runtime: this.runtime, config: this.o.config }));
      if (c.status >= 300) return `could not create the session pod (${k8sErrorText(c)})`;
    } else if (pod.status >= 300) return `could not read the session pod (${k8sErrorText(pod)})`;
    // Wait until it runs.
    const until = Date.now() + (this.o.readyTimeoutMs ?? 180_000);
    for (;;) {
      const g = await this.api('GET', `${podPath}/${this.names.pod}`);
      const phase = g.json?.status?.phase;
      const ready = (g.json?.status?.containerStatuses || []).some((s: any) => s?.name === K8S_CONTAINER && s?.ready);
      if (phase === 'Running' && ready) break;
      if (phase === 'Failed' || phase === 'Succeeded') return `the session pod stopped (${phase}: ${g.json?.status?.reason ?? g.json?.status?.message ?? 'no reason given'})`;
      if (Date.now() > until) {
        const waiting = (g.json?.status?.containerStatuses || [])[0]?.state?.waiting;
        return `the session pod did not become ready in time${waiting ? ` (${waiting.reason}: ${String(waiting.message ?? '').slice(0, 160)})` : ''}`;
      }
      await sleep(this.o.pollMs ?? 2000);
    }
    // Tooling probe inside the pod.
    const probe = await this.transport().run(
      `printf 'tar=%s\\nfind=%s\\ntimeout=%s\\n' "$(tar --version 2>/dev/null | head -1)" "$(find --version 2>/dev/null | head -1)" "$(command -v timeout)"; exit 0`,
      null, { timeoutMs: 60_000 },
    );
    if (probe.transportError) return `could not exec in the session pod: ${probe.transportError}`;
    const text = probe.stdout.toString('utf8');
    if (!/tar=.*GNU tar/.test(text)) return 'the workspace image needs GNU tar';
    if (!/find=.*GNU findutils/.test(text)) return 'the workspace image needs GNU find (findutils)';
    this.hasTimeout = /timeout=\S+/.test(text);
    return null;
  }

  protected async spawnInteractiveImpl(req: InteractiveSpawnRequest): Promise<InteractiveSpawnResult> {
    if (!this.conn) return { ok: false, reason: 'not connected' };
    const proc = k8sInteractive(this.conn, { namespace: this.ns, pod: this.names.pod, container: K8S_CONTAINER }, ['bash', '-c', `cd "$1" && eval "$2"`, 'digby-lsp', req.cwd, req.script]);
    return { ok: true, proc };
  }

  /** Release = delete the pod (the PVC — the checkout — and the policy stay). */
  protected async teardown(): Promise<void> {
    if (!this.req) return;
    await this.api('DELETE', `/api/v1/namespaces/${encodeURIComponent(this.ns)}/pods/${this.names.pod}`, { gracePeriodSeconds: 0 }).catch(() => undefined);
  }

  /** Remove everything this session created (pod, PVC, NetworkPolicy). */
  async destroy(): Promise<void> {
    if (!this.req) { try { this.conn = this.o.connection ?? await resolveK8sConnection(this.o.config, this.o.secrets); this.req = k8sRequester(this.conn); } catch { return; } }
    const ns = encodeURIComponent(this.ns);
    await this.api('DELETE', `/api/v1/namespaces/${ns}/pods/${this.names.pod}`, { gracePeriodSeconds: 0 }).catch(() => undefined);
    await this.api('DELETE', `/apis/networking.k8s.io/v1/namespaces/${ns}/networkpolicies/${this.names.netpol}`).catch(() => undefined);
    await this.api('DELETE', `/api/v1/namespaces/${ns}/persistentvolumeclaims/${this.names.pvc}`).catch(() => undefined);
  }
}

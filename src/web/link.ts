import { formatPlan, parsePlan, SagaError, type PlannedFault } from '../engine/index.ts';

// Everything needed to replay a run lives after the # of the address, which browsers do not send to a server.
export interface Shared { sample?: string; text?: string; plan?: PlannedFault[]; rule?: string; maxFaults?: number; maxRuns?: number }

export function writeLink(s: Shared): string {
  const q = new URLSearchParams();
  if (s.sample) q.set('sample', s.sample);
  else if (s.text !== undefined) q.set('saga', btoa(String.fromCharCode(...new TextEncoder().encode(s.text))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
  if (s.maxFaults !== undefined) q.set('failures', String(s.maxFaults));
  if (s.maxRuns !== undefined) q.set('runs', String(s.maxRuns));
  if (s.rule) q.set('rule', s.rule);
  if (s.plan) q.set('plan', formatPlan(s.plan));
  return `#${q.toString().replace(/%3A/g, ':').replace(/%2C/g, ',').replace(/%3D/g, '=')}`;
}

export function readLink(hash: string): Shared {
  const q = new URLSearchParams(hash.replace(/^#/, ''));
  const out: Shared = {};
  const num = (k: string) => (/^\d{1,7}$/.test(q.get(k) ?? '') ? Number(q.get(k)) : undefined);
  if (q.get('sample')) out.sample = q.get('sample')!;
  if (q.get('saga')) {
    try {
      out.text = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(atob(q.get('saga')!.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)));
    } catch { throw new SagaError('The saga in this link is damaged. Part of the link may be missing.'); }
  }
  out.maxFaults = num('failures');
  out.maxRuns = num('runs');
  if (q.get('rule')) out.rule = q.get('rule')!;
  if (q.has('plan')) out.plan = parsePlan(q.get('plan')!);
  return out;
}

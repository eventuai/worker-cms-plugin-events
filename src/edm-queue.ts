import { soleTenant, tenantById, tenantClientEnv } from '@lionrockjs/worker-cms-plugin';
import { chargeCreditAction, CmsApiError, CmsClient } from './cms';
import type { EmailDelivery } from './edm';

interface QueueEnv {
  MAIL_QUEUE?: Queue<EmailDelivery>;
  TENANTS?: KVNamespace;
  CMS_URL?: string;
  PLUGIN_SECRET?: string;
}

interface Pending {
  id: string;
  count: number;
  kind: 'queue' | 'billing';
}

interface Checkpoint {
  fingerprint: string;
  total: number;
  next: number;
  billed: boolean;
  pending?: Pending;
}

interface EnqueueInput {
  fingerprint: string;
  total: number;
  offset: number;
  messages: EmailDelivery[];
  edmId: number;
  listId: number;
  batchId: string;
  tenantId?: string;
  actingUserId: string | null;
  /** The host's signed proof of that user, without which it refuses to charge. Never stored. */
  actingToken: string | null;
}

export type QueueProgress = {
  status: 'new' | 'ready' | 'complete' | 'busy' | 'retryable' | 'review' | 'plan_changed' | 'plan_invalid' | 'stale_review' | 'hidden' | 'billing_refused';
  next: number;
  total?: number;
  pending?: Pending;
  billing?: { status: number; code: string; body: unknown };
};

// Cloudflare documents these suffixed error codes as producer rejections.
// Unknown errors, including timeouts and internal errors, require review.
function confirmedRejection(error: unknown): boolean {
  return error instanceof Error && /\b(?:1020[2-8]|1025[0-3])\)?\s*$/.test(error.message);
}

/** One object per tenant, EDM, guest list, and send batch. Stores only progress
 * and a fingerprint. Recipient addresses and message bodies are transient. */
export class EdmQueueProgress {
  private active = false;

  constructor(private readonly state: DurableObjectState, private readonly env: QueueEnv) {}

  async fetch(request: Request): Promise<Response> {
    // Serialize the external queue call without blocking unrelated objects.
    if (this.active) return Response.json({ status: 'busy', next: 0 } satisfies QueueProgress);
    this.active = true;
    try {
      const checkpoint = await this.state.storage.get<Checkpoint>('checkpoint');
      const action = new URL(request.url).pathname;
      if (action === '/status') return Response.json(this.progress(checkpoint));
      if (action === '/resolve') {
        const review = await request.json<{ attempt: string; decision: 'accepted' | 'not_accepted' }>();
        const pending = checkpoint?.pending;
        if (!checkpoint || !pending || pending.id !== review.attempt ||
          (review.decision !== 'accepted' && review.decision !== 'not_accepted')) {
          return Response.json({ ...this.progress(checkpoint), status: 'stale_review' } satisfies QueueProgress);
        }
        if (review.decision === 'accepted') {
          if (pending.kind === 'billing') checkpoint.billed = true;
          else checkpoint.next += pending.count;
        }
        delete checkpoint.pending;
        await this.save(checkpoint);
        console.info('[events-suite] EDM queue review recorded', { attemptId: pending.id, kind: pending.kind, decision: review.decision });
        return Response.json(this.progress(checkpoint));
      }
      if (action !== '/enqueue') return new Response(null, { status: 404 });
      return Response.json(await this.enqueue(checkpoint, await request.json<EnqueueInput>()));
    } finally {
      this.active = false;
    }
  }

  private save(checkpoint: Checkpoint): Promise<void> {
    return this.state.storage.put('checkpoint', checkpoint);
  }

  private progress(checkpoint?: Checkpoint): QueueProgress {
    if (!checkpoint) return { status: 'new', next: 0 };
    const { next, total, pending } = checkpoint;
    return { status: pending ? 'review' : next === total ? 'complete' : 'ready', next, total, ...(pending ? { pending } : {}) };
  }

  private async enqueue(saved: Checkpoint | undefined, input: EnqueueInput): Promise<QueueProgress> {
    const checkpoint = saved ?? { fingerprint: input.fingerprint, total: input.total, next: 0, billed: false };
    if (checkpoint.pending) return this.progress(checkpoint);
    if (checkpoint.fingerprint !== input.fingerprint || checkpoint.total !== input.total) {
      return { ...this.progress(checkpoint), status: 'plan_changed' };
    }
    if (checkpoint.total === 0 && !saved) await this.save(checkpoint);
    if (input.offset !== checkpoint.next || checkpoint.next === checkpoint.total) return this.progress(checkpoint);
    if (!input.messages.length || input.messages.length > 100 || input.offset + input.messages.length > input.total) {
      throw new Error('Invalid EDM queue chunk');
    }
    if (!this.env.MAIL_QUEUE) throw new Error('MAIL_QUEUE is not configured');

    if (!checkpoint.billed && input.actingUserId) {
      const tenant = input.tenantId ? await tenantById(this.env, input.tenantId) : await soleTenant(this.env);
      if (!tenant) throw new Error('EDM billing tenant is unavailable');
      const cms = new CmsClient(tenantClientEnv(this.env, tenant)).actAs(input.actingUserId, input.actingToken);
      checkpoint.pending = { id: crypto.randomUUID(), count: 0, kind: 'billing' };
      await this.save(checkpoint);
      try {
        await chargeCreditAction(cms, 'send_edm', checkpoint.total, {
          entityType: 'edm',
          entityId: input.edmId,
          note: `Send to guest list ${input.listId}`,
          chargeId: `edm-list:${input.edmId}:${input.listId}:${input.batchId}`,
        });
      } catch (error) {
        if (!(error instanceof CmsApiError) || (error.status !== 402 && error.status !== 409)) throw error;
        delete checkpoint.pending;
        await this.save(checkpoint);
        return { ...this.progress(checkpoint), status: 'billing_refused', billing: { status: error.status, code: error.code, body: error.detail } };
      }
    }
    checkpoint.billed = true;

    const pending: Pending = { id: crypto.randomUUID(), count: input.messages.length, kind: 'queue' };
    checkpoint.pending = pending;
    // If the instance exits during sendBatch, the persisted marker blocks
    // replay. A known rejection clears it without moving the cursor.
    await this.save(checkpoint);
    try {
      await this.env.MAIL_QUEUE.sendBatch(input.messages.map((body) => ({
        body: { ...body, queueAttemptId: pending.id }, contentType: 'json',
      })));
    } catch (error) {
      if (!confirmedRejection(error)) {
        console.warn('[events-suite] EDM queue outcome unknown', {
          edmId: input.edmId, listId: input.listId, attemptId: pending.id, offset: checkpoint.next, count: pending.count,
        });
        return this.progress(checkpoint);
      }
      delete checkpoint.pending;
      await this.save(checkpoint);
      return { ...this.progress(checkpoint), status: 'retryable' };
    }
    checkpoint.next += pending.count;
    delete checkpoint.pending;
    await this.save(checkpoint);
    return this.progress(checkpoint);
  }
}

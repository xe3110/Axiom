import { EventEmitter } from 'node:events';
import type { ActivityEvent, LiveEvent } from '../shared/types.ts';
import { j, now, run } from './db.ts';

const emitter = new EventEmitter();
emitter.setMaxListeners(200);

export function publish(event: LiveEvent) {
  emitter.emit('live', event);
}

export function subscribe(fn: (e: LiveEvent) => void) {
  emitter.on('live', fn);
  return () => emitter.off('live', fn);
}

/** Persists an activity-log entry and pushes it live. */
export function activity(type: string, message: string, opts: { investigationId?: string | null; projectId?: string | null; data?: unknown } = {}) {
  const createdAt = now();
  const r = run(
    'INSERT INTO events (investigation_id, project_id, type, message, data_json, created_at) VALUES (?,?,?,?,?,?)',
    opts.investigationId ?? null, opts.projectId ?? null, type, message, j(opts.data ?? null), createdAt,
  );
  const event: ActivityEvent = {
    id: Number(r.lastInsertRowid), investigationId: opts.investigationId ?? null, projectId: opts.projectId ?? null,
    type, message, data: opts.data ?? null, createdAt,
  };
  publish({ type: 'activity', event });
  return event;
}

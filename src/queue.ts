// What was collected and not sent yet. It lives in memory only.
import { LIMITS, sourceOf, type Definition, type Point, type PushRequest, type Snapshot } from "./protocol";

const KEEP_MS = 6 * 3_600_000;

export type Batch = Required<PushRequest>;

export class Queue {
  /** Every definition seen since the start, and the keys whose definition the server does not have yet. */
  private definitions = new Map<string, Definition>();
  private undefinedKeys = new Set<string>();
  /** Under key and time, because the server stores one point per key and minute and keeps the first. */
  private points = new Map<string, { point: Point; at: number }>();
  /** The newest document per key. */
  private snapshots = new Map<string, Snapshot>();

  add({ definitions = [], points = [], snapshots = [] }: PushRequest, now: number) {
    for (const definition of definitions) {
      if (Bun.deepEquals(this.definitions.get(definition.key), definition)) continue;
      this.definitions.set(definition.key, definition);
      this.undefinedKeys.add(definition.key);
    }
    for (const point of points) {
      const id = `${point.key} ${point.ts}`;
      if (!this.points.has(id)) this.points.set(id, { point, at: now });
    }
    for (const snapshot of snapshots) this.snapshots.set(snapshot.key, snapshot);
  }

  /** The next push, or null. Everything stays in the queue until sent(), so a lost answer costs nothing. `onSeq`: of every source. */
  take(now: number, onSeq: Record<string, number>): Batch | null {
    for (const [id, { at }] of this.points) if (now - at > KEEP_MS) this.points.delete(id);

    const batch: Batch = { definitions: [], points: [], snapshots: [], sources: {} };
    let bytes = emptySize(onSeq);
    const fill = <T extends { key: string }>(list: T[], items: Iterable<T>, max: number): boolean => {
      for (const item of items) {
        const more = size(item) + 1;
        if (list.length === max || bytes + more > LIMITS.pushBytes) return false;
        bytes += more;
        list.push(item);
        batch.sources[sourceOf(item.key)] = onSeq[sourceOf(item.key)];
      }
      return true;
    };
    // What fits in no push would hold up everything behind it. The points of a key go with its definition.
    for (const definition of this.pendingDefinitions()) if (!fits(definition, onSeq)) this.drop((key) => key === definition.key);
    for (const [key, snapshot] of this.snapshots) if (!fits(snapshot, onSeq)) this.snapshots.delete(key);
    // Points go only after every definition has gone, because the server refuses a point of a key it does not know.
    if (fill(batch.definitions, this.pendingDefinitions(), LIMITS.pushDefinitions)) {
      fill(batch.points, this.pendingPoints(), LIMITS.pushPoints);
      fill(batch.snapshots, this.snapshots.values(), Infinity);
    }
    return batch.definitions.length + batch.points.length + batch.snapshots.length ? batch : null;
  }

  /** Takes a batch out of the queue, except for the keys that must go again together with their definition. */
  sent(batch: Batch, again: (key: string) => boolean) {
    const keys = new Set([...batch.definitions, ...batch.points, ...batch.snapshots].map((item) => item.key));
    // A changed definition or newer data under the same key and time may have arrived while the older was on its way.
    for (const definition of batch.definitions) if (this.definitions.get(definition.key) === definition) this.undefinedKeys.delete(definition.key);
    for (const key of keys) if (again(key) && this.definitions.has(key)) this.undefinedKeys.add(key);
    for (const point of batch.points) {
      const id = `${point.key} ${point.ts}`;
      if (!again(point.key) && this.points.get(id)?.point === point) this.points.delete(id);
    }
    for (const snapshot of batch.snapshots) if (!again(snapshot.key) && this.snapshots.get(snapshot.key) === snapshot) this.snapshots.delete(snapshot.key);
  }

  defined(key: string): boolean {
    return this.definitions.has(key);
  }

  classOf(key: string) {
    return this.definitions.get(key)?.class ?? "normal";
  }

  /** Forgets the unsent data and the definitions of these keys. */
  drop(which: (key: string) => boolean) {
    const keys = new Set([...this.definitions.keys(), ...this.snapshots.keys(), ...[...this.points.values()].map((p) => p.point.key)].filter(which));
    for (const [id, { point }] of this.points) if (keys.has(point.key)) this.points.delete(id);
    for (const key of keys) {
      this.definitions.delete(key);
      this.undefinedKeys.delete(key);
      this.snapshots.delete(key);
    }
  }

  private *pendingDefinitions() {
    for (const key of this.undefinedKeys) yield this.definitions.get(key)!;
  }

  private *pendingPoints() {
    for (const { point } of this.points.values()) yield point;
  }
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
/** With all sources, so what is in the push never needs more. */
const emptySize = (onSeq: Record<string, number>) => size({ definitions: [], points: [], snapshots: [], sources: onSeq });

/** Whether this definition or document goes into a push at all. `onSeq`: of every source. */
export const fits = (item: Definition | Snapshot, onSeq: Record<string, number>) => emptySize(onSeq) + size(item) + 1 <= LIMITS.pushBytes;

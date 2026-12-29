import logger from "../../lib/core/logger";

/** Types & Interfaces */
export type ItemFn<T = any> = () => Promise<T>;

interface ItemWrapper {
  fn: ItemFn;
  id?: string;
  weight: number;
  reject: (reason?: unknown) => void;
}

interface StatsEntry {
  item: Pick<ItemWrapper, "id" | "weight"> | null;
  time: number;
}

export type QueueStats = {
  min: StatsEntry;
  max: StatsEntry;
  avg: number;
  settledCount: number;
  totalDuration: number;
  realRate: number;
  failedItems: (string | undefined)[];
  failedCount: number;
};

export type OnFinishListener = (stats: QueueStats) => void;

export interface QueueOptions {
  rateLimit?: number;
  maxConcurrent?: number;
}

export class TaskQueue {
  private readonly log = logger.child({ service: "queue" });
  private readonly rateLimitDelay: number;
  private readonly maxConcurrent: number;

  private startTime: number | null = null;
  private settledCount = 0;
  private averageSum = 0;
  private failedCount = 0;
  private failedItems: (string | undefined)[] = [];

  private min: StatsEntry = { item: null, time: Infinity };
  private max: StatsEntry = { item: null, time: -Infinity };

  // Optimization: Pointer-based queue avoids O(n) array re-indexing
  private queue: (ItemWrapper | undefined)[] = [];
  private head = 0;
  private nextStartAt = 0;

  private runningCount = 0;
  private isProcessing = false;

  private onFinishListeners: OnFinishListener[] = [];
  private waitPromises: Array<(stats: QueueStats) => void> = [];

  constructor({ rateLimit = 25, maxConcurrent = 100 }: QueueOptions = {}) {
    const safeRateLimit = Number.isFinite(rateLimit) && rateLimit > 0 ? rateLimit : 25;
    const safeMaxConcurrent = Number.isFinite(maxConcurrent) && maxConcurrent > 0
      ? Math.max(1, Math.floor(maxConcurrent))
      : 100;

    this.rateLimitDelay = 1000 / safeRateLimit;
    this.maxConcurrent = safeMaxConcurrent;
  }

  public enqueue<T = any>(fn: ItemFn<T>, id?: string, weight = 1): Promise<T> {
    if (this.startTime === null) {
      this.startTime = performance.now();
      this.settledCount = 0;
      this.averageSum = 0;
      this.failedCount = 0;
      this.failedItems = [];
      this.min = { item: null, time: Infinity };
      this.max = { item: null, time: -Infinity };
    }

    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id,
        weight: Number.isFinite(weight) && weight > 0 ? weight : 1,
        reject,
        fn: async () => {
          try {
            const result = await fn();
            resolve(result);
            return result;
          } catch (err) {
            reject(err);
            throw err;
          }
        },
      });

      this.process();
    });
  }

  public getStats(): QueueStats {
    const totalDuration = this.startTime !== null ? performance.now() - this.startTime : 0;
    return {
      min: this.min.item ? { ...this.min } : { item: null, time: 0 },
      max: this.max.item ? { ...this.max } : { item: null, time: 0 },
      avg: this.settledCount === 0 ? 0 : this.averageSum / this.settledCount,
      settledCount: this.settledCount,
      totalDuration,
      realRate: totalDuration === 0 ? 0 : (this.settledCount / totalDuration) * 1000,
      failedItems: this.failedItems.slice(),
      failedCount: this.failedCount,
    };
  }

  // Restored: Public listener registration
  public onFinish(fn: OnFinishListener): void {
    this.onFinishListeners.push(fn);
  }

  public waitUntilFinished(): Promise<QueueStats> {
    if (this.head >= this.queue.length && this.runningCount === 0) {
      return Promise.resolve(this.getStats());
    }
    return new Promise((resolve) => { this.waitPromises.push(resolve) });
  }

  public clear(): void {
    const cancellationError = new Error("Queue item cancelled before execution");
    for (let i = this.head; i < this.queue.length; i++) {
      this.queue[i]?.reject(cancellationError);
    }

    this.queue = [];
    this.head = 0;
    if (this.runningCount === 0) this.triggerFinish();
  }

  private async process(): Promise<void> {
    if (this.isProcessing || this.head >= this.queue.length) return;
    this.isProcessing = true;

    while (this.head < this.queue.length) {
      if (this.runningCount >= this.maxConcurrent) {
        this.isProcessing = false;
        return;
      }

      const delayMs = this.nextStartAt - performance.now();
      if (delayMs >= 1) {
        await new Promise(resolve => { setTimeout(resolve, delayMs) });
        continue;
      }

      const item = this.queue[this.head];
      this.queue[this.head++] = undefined;
      if (!item) continue;
      this.runningCount++;
      this.nextStartAt = Math.max(this.nextStartAt, performance.now()) + this.rateLimitDelay * item.weight;

      this.executeTask(item);

      // Periodic memory cleanup for very large queues
      if (this.head > 1000) {
        this.queue = this.queue.slice(this.head);
        this.head = 0;
      }
    }

    this.isProcessing = false;
  }

  private async executeTask(item: ItemWrapper): Promise<void> {
    const start = performance.now();
    try {
      await item.fn();
    } catch (error) {
      this.log.warn({ err: error, itemId: item.id }, "Queue item failed");
      this.failedCount++;
      if (this.failedItems.length < 500) this.failedItems.push(item.id);
    } finally {
      this.updateMetrics(item, performance.now() - start);
      this.runningCount--;

      if (this.head >= this.queue.length && this.runningCount === 0) {
        this.triggerFinish();
      } else {
        this.process();
      }
    }
  }

  private updateMetrics({ id, weight }: ItemWrapper, duration: number): void {
    // Never keep a completed job's closure (and its personalised mail) in stats.
    if (duration < this.min.time) this.min = { item: { id, weight }, time: duration };
    if (duration > this.max.time) this.max = { item: { id, weight }, time: duration };
    this.averageSum += duration;
    this.settledCount++;
  }

  private triggerFinish(): void {
    if (this.startTime === null) return;
    const stats = this.getStats();

    // Clear start time to allow the queue to "restart" if new items are added later
    this.startTime = null;

    // Execute all registered onFinish callbacks
    this.onFinishListeners.forEach(fn => fn(stats));

    // Resolve all promises waiting for completion
    while (this.waitPromises.length > 0) {
      this.waitPromises.shift()!(stats);
    }
  }
}

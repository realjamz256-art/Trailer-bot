import { randomUUID } from "node:crypto";
import { createClient } from "redis";
import { logger } from "./logger.ts";
import { setRedisReady } from "./readiness.ts";

export const MAX_SAVED_VIDEO_RESULTS = 10;
export const SAVED_VIDEO_RESULT_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

const SAVED_VIDEO_RESULT_TTL_SECONDS = SAVED_VIDEO_RESULT_TTL_MS / 1_000;
const METRICS_KEY = "trailer-bot:metrics";
const RESULT_KEY_PREFIX = "trailer-bot:results";
const DUPLICATE_KEY_PREFIX = "trailer-bot:duplicate";

export type SavedVideoResult = {
  id: string;
  chatId: number;
  userId: number;
  fileId: string;
  fileName: string;
  fileSize: number;
  sourceFingerprint: string;
  createdAt: number;
};

type DuplicateEntry =
  | { state: "processing"; createdAt: number }
  | { state: "completed"; createdAt: number; result: SavedVideoResult };

export type DuplicateReservation =
  { reserved: true } | { reserved: false; entry: DuplicateEntry | null };

export function isSavedVideoResult(value: unknown): value is SavedVideoResult {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Partial<SavedVideoResult>;
  return (
    typeof entry.id === "string" &&
    Number.isSafeInteger(entry.chatId) &&
    Number.isSafeInteger(entry.userId) &&
    typeof entry.fileId === "string" &&
    typeof entry.fileName === "string" &&
    typeof entry.fileSize === "number" &&
    Number.isFinite(entry.fileSize) &&
    typeof entry.sourceFingerprint === "string" &&
    Number.isSafeInteger(entry.createdAt)
  );
}

function parseDuplicateEntry(value: string | null): DuplicateEntry | null {
  if (!value) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const entry = parsed as Partial<DuplicateEntry>;
  if (
    entry.state === "processing" &&
    typeof entry.createdAt === "number" &&
    Number.isSafeInteger(entry.createdAt)
  ) {
    return { state: "processing", createdAt: entry.createdAt };
  }
  if (
    entry.state === "completed" &&
    typeof entry.createdAt === "number" &&
    Number.isSafeInteger(entry.createdAt) &&
    isSavedVideoResult(entry.result)
  ) {
    return {
      state: "completed",
      createdAt: entry.createdAt,
      result: entry.result,
    };
  }
  return null;
}

export function selectRetainedVideoResults(
  existing: SavedVideoResult[],
  newest: SavedVideoResult,
  now = Date.now(),
): { retained: SavedVideoResult[]; evicted: SavedVideoResult[] } {
  const valid = existing.filter(
    (result) =>
      isSavedVideoResult(result) &&
      result.createdAt > now - SAVED_VIDEO_RESULT_TTL_MS,
  );
  const retained = [newest, ...valid]
    .filter(
      (result, index, all) =>
        all.findIndex((candidate) => candidate.id === result.id) === index,
    )
    .slice(0, MAX_SAVED_VIDEO_RESULTS);
  const retainedIds = new Set(retained.map((result) => result.id));
  return {
    retained,
    evicted: [...existing, newest].filter(
      (result) => !retainedIds.has(result.id),
    ),
  };
}

function resultKey(userId: number): string {
  return `${RESULT_KEY_PREFIX}:${userId}`;
}

function duplicateKey(
  chatId: number,
  userId: number,
  fingerprint: string,
): string {
  return `${DUPLICATE_KEY_PREFIX}:${chatId}:${userId}:${fingerprint}`;
}

function parseResultList(contents: string[]): SavedVideoResult[] {
  const results: SavedVideoResult[] = [];
  for (const content of contents) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(content);
    } catch {
      continue;
    }
    if (isSavedVideoResult(parsed)) results.push(parsed);
  }
  return results;
}

export class RedisBotService {
  readonly #client;

  constructor(url: string) {
    this.#client = createClient({ url });
    this.#client.on("ready", () => setRedisReady(true));
    this.#client.on("end", () => setRedisReady(false));
    this.#client.on("error", (error: Error) => {
      setRedisReady(false);
      logger.warn({ code: error.name }, "Redis connection reported an error");
    });
  }

  get isReady(): boolean {
    return this.#client.isReady;
  }

  async connect(): Promise<void> {
    await this.#client.connect();
  }

  async disconnect(): Promise<void> {
    if (this.#client.isOpen) await this.#client.quit();
  }

  async startMonitoring(): Promise<void> {
    await this.clearInProgressDuplicates();
    const now = Date.now();
    await this.#client.hSet(METRICS_KEY, {
      startedAt: String(now),
      heartbeatAt: String(now),
      health: "starting",
      activeJobId: "",
      activeProgress: "0",
      queueLength: "0",
      preparingCount: "0",
      readyCount: "0",
    });
    await this.#client.hIncrBy(METRICS_KEY, "restartCount", 1);
  }

  async setHealth(health: "starting" | "healthy" | "stopping"): Promise<void> {
    await this.#client.hSet(METRICS_KEY, {
      health,
      heartbeatAt: String(Date.now()),
    });
  }

  async recordUpdate(updateType: string): Promise<void> {
    await this.#client
      .multi()
      .hIncrBy(METRICS_KEY, "updatesReceived", 1)
      .hIncrBy(METRICS_KEY, `updates:${updateType}`, 1)
      .hSet(METRICS_KEY, "heartbeatAt", String(Date.now()))
      .exec();
  }

  async setJobState(
    queueLength: number,
    activeJobId = "",
    progress = 0,
    preparingCount = 0,
    readyCount = 0,
  ): Promise<void> {
    await this.#client.hSet(METRICS_KEY, {
      queueLength: String(queueLength),
      preparingCount: String(preparingCount),
      readyCount: String(readyCount),
      activeJobId,
      activeProgress: String(Math.max(0, Math.min(100, Math.floor(progress)))),
      heartbeatAt: String(Date.now()),
    });
  }

  async recordJobFinished(
    outcome: "completed" | "failed" | "cancelled",
  ): Promise<void> {
    const counter = `jobs${outcome[0]?.toUpperCase()}${outcome.slice(1)}`;
    await this.#client
      .multi()
      .hIncrBy(METRICS_KEY, counter, 1)
      .hSet(METRICS_KEY, {
        activeJobId: "",
        activeProgress: "0",
        heartbeatAt: String(Date.now()),
      })
      .exec();
  }

  async recordError(code: string, source: string): Promise<void> {
    await this.#client
      .multi()
      .hIncrBy(METRICS_KEY, "errors", 1)
      .hSet(METRICS_KEY, {
        lastErrorCode: code.slice(0, 80),
        lastErrorSource: source.slice(0, 40),
        lastErrorAt: String(Date.now()),
        heartbeatAt: String(Date.now()),
      })
      .exec();
  }

  async recordDuplicate(): Promise<void> {
    await this.#client.hIncrBy(METRICS_KEY, "duplicatesSkipped", 1);
  }

  async getMonitoringReport(): Promise<string> {
    const metrics = await this.#client.hGetAll(METRICS_KEY);
    const startedAt = Number(metrics["startedAt"]);
    const heartbeatAt = Number(metrics["heartbeatAt"]);
    const activeJobId = metrics["activeJobId"] || "";
    const errorAt = Number(metrics["lastErrorAt"]);
    const uptimeSeconds = Number.isSafeInteger(startedAt)
      ? Math.max(0, Math.floor((Date.now() - startedAt) / 1_000))
      : 0;

    return [
      "Redis bot monitor",
      `Redis: ${this.#client.isReady ? "connected" : "disconnected"}`,
      `Bot health: ${metrics["health"] ?? "unknown"}`,
      `Process uptime: ${formatUptime(uptimeSeconds)}`,
      `Restarts: ${metrics["restartCount"] ?? "0"}`,
      `Telegram updates: ${metrics["updatesReceived"] ?? "0"}`,
      `Jobs completed / failed / cancelled: ${metrics["jobsCompleted"] ?? "0"} / ${metrics["jobsFailed"] ?? "0"} / ${metrics["jobsCancelled"] ?? "0"}`,
      `Duplicate submissions skipped: ${metrics["duplicatesSkipped"] ?? "0"}`,
      `Queue length: ${metrics["queueLength"] ?? "0"}`,
      `Preparing / ready videos: ${metrics["preparingCount"] ?? "0"} / ${metrics["readyCount"] ?? "0"}`,
      `Active job: ${activeJobId ? `${activeJobId.slice(0, 8)} · ${metrics["activeProgress"] ?? "0"}%` : "none"}`,
      `Recorded errors: ${metrics["errors"] ?? "0"}`,
      `Last heartbeat: ${formatTimestamp(heartbeatAt)}`,
      `Last error: ${metrics["lastErrorCode"] ? `${metrics["lastErrorCode"]} (${metrics["lastErrorSource"] ?? "unknown"} · ${formatTimestamp(errorAt)})` : "none"}`,
    ].join("\n");
  }

  async reserveDuplicate(
    chatId: number,
    userId: number,
    fingerprint: string,
  ): Promise<DuplicateReservation> {
    const key = duplicateKey(chatId, userId, fingerprint);
    const entry: DuplicateEntry = {
      state: "processing",
      createdAt: Date.now(),
    };
    const reserved = await this.#client.set(key, JSON.stringify(entry), {
      NX: true,
      EX: SAVED_VIDEO_RESULT_TTL_SECONDS,
    });
    if (reserved === "OK") return { reserved: true };

    const current = await this.#client.get(key);
    const existing = parseDuplicateEntry(current);
    if (existing) return { reserved: false, entry: existing };

    await this.#client.del(key);
    const retried = await this.#client.set(key, JSON.stringify(entry), {
      NX: true,
      EX: SAVED_VIDEO_RESULT_TTL_SECONDS,
    });
    if (retried === "OK") return { reserved: true };
    return {
      reserved: false,
      entry: parseDuplicateEntry(await this.#client.get(key)),
    };
  }

  async completeDuplicate(result: SavedVideoResult): Promise<void> {
    const entry: DuplicateEntry = {
      state: "completed",
      createdAt: result.createdAt,
      result,
    };
    await this.#client.set(
      duplicateKey(result.chatId, result.userId, result.sourceFingerprint),
      JSON.stringify(entry),
      { EX: SAVED_VIDEO_RESULT_TTL_SECONDS },
    );
  }

  async releaseDuplicate(
    chatId: number,
    userId: number,
    fingerprint: string | undefined,
  ): Promise<void> {
    if (!fingerprint) return;
    await this.#client.del(duplicateKey(chatId, userId, fingerprint));
  }

  async saveVideoResult(
    result: Omit<SavedVideoResult, "id">,
  ): Promise<SavedVideoResult> {
    const saved: SavedVideoResult = { ...result, id: randomUUID() };
    const key = resultKey(saved.userId);
    const existing = parseResultList(await this.#client.lRange(key, 0, -1));
    const { retained, evicted } = selectRetainedVideoResults(existing, saved);

    const transaction = this.#client.multi().del(key);
    if (retained.length > 0) {
      transaction
        .rPush(
          key,
          retained.map((entry) => JSON.stringify(entry)),
        )
        .expire(key, SAVED_VIDEO_RESULT_TTL_SECONDS);
    }
    await transaction.exec();
    for (const previous of evicted) {
      if (previous.sourceFingerprint !== saved.sourceFingerprint) {
        await this.releaseDuplicate(
          previous.chatId,
          previous.userId,
          previous.sourceFingerprint,
        );
      }
    }
    return saved;
  }

  async listVideoResults(
    chatId: number,
    userId: number,
  ): Promise<SavedVideoResult[]> {
    const key = resultKey(userId);
    const existing = parseResultList(await this.#client.lRange(key, 0, -1));
    const valid = existing
      .filter(
        (result) => result.createdAt > Date.now() - SAVED_VIDEO_RESULT_TTL_MS,
      )
      .slice(0, MAX_SAVED_VIDEO_RESULTS);
    if (valid.length !== existing.length) {
      const transaction = this.#client.multi().del(key);
      if (valid.length > 0) {
        transaction
          .rPush(
            key,
            valid.map((entry) => JSON.stringify(entry)),
          )
          .expire(key, SAVED_VIDEO_RESULT_TTL_SECONDS);
      }
      await transaction.exec();
    }
    return valid.filter((result) => result.chatId === chatId);
  }

  async touchHeartbeat(): Promise<void> {
    await this.#client.hSet(METRICS_KEY, "heartbeatAt", String(Date.now()));
  }

  async clearInProgressDuplicates(): Promise<void> {
    for await (const keys of this.#client.scanIterator({
      MATCH: `${DUPLICATE_KEY_PREFIX}:*`,
    })) {
      for (const key of keys) {
        const entry = parseDuplicateEntry(await this.#client.get(key));
        if (entry?.state === "processing") await this.#client.del(key);
      }
    }
  }
}

export function formatUptime(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3_600);
  const minutes = Math.floor((seconds % 3_600) / 60);
  const remainingSeconds = seconds % 60;
  return [
    ...(days ? [`${days}d`] : []),
    ...(hours || days ? [`${hours}h`] : []),
    ...(minutes || hours || days ? [`${minutes}m`] : []),
    `${remainingSeconds}s`,
  ].join(" ");
}

function formatTimestamp(timestamp: number): string {
  return Number.isSafeInteger(timestamp) && timestamp > 0
    ? new Date(timestamp).toISOString()
    : "never";
}

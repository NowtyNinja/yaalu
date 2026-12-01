import { Pool, PoolConfig } from 'pg';
import { config } from '../config';
import { logger } from '../utils/logger';

export interface CloudStorageStatus {
  mode: 'postgresql' | 'local_disk';
  provider: 'neon' | 'supabase' | 'render' | 'postgres' | 'local';
  connected: boolean;
  lastSyncedAt: string | null;
  lastError: string | null;
}

class CloudPostgresAdapter {
  private pool: Pool | null = null;
  private isConnected = false;
  private lastSyncedAt: string | null = null;
  private lastError: string | null = null;
  private syncTimer: NodeJS.Timeout | null = null;
  private pendingSnapshot: Record<string, any> | null = null;
  private activeWritePromise: Promise<void> | null = null;

  public isConfigured(): boolean {
    return Boolean(config.database.url);
  }

  private detectProvider(rawUrl: string): CloudStorageStatus['provider'] {
    if (!rawUrl) return 'local';
    const lower = rawUrl.toLowerCase();
    if (lower.includes('neon.tech')) return 'neon';
    if (lower.includes('supabase.co') || lower.includes('supabase.com') || lower.includes('pooler.supabase')) {
      return 'supabase';
    }
    if (lower.includes('render.com') || lower.includes('dpg-')) return 'render';
    return 'postgres';
  }

  private buildPoolConfig(rawUrl: string): PoolConfig {
    let isLocalHost = false;
    try {
      const parsed = new URL(rawUrl);
      const host = parsed.hostname.toLowerCase();
      isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    } catch (_) {}

    const sslDisabled = config.database.sslMode === 'disable' || isLocalHost;
    return {
      connectionString: rawUrl,
      ssl: sslDisabled ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
    };
  }

  public getStatus(): CloudStorageStatus {
    const rawUrl = config.database.url;
    if (!rawUrl) {
      return {
        mode: 'local_disk',
        provider: 'local',
        connected: false,
        lastSyncedAt: null,
        lastError: null,
      };
    }

    return {
      mode: 'postgresql',
      provider: this.detectProvider(rawUrl),
      connected: this.isConnected,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
    };
  }

  public async init(): Promise<boolean> {
    const rawUrl = config.database.url;
    if (!rawUrl) {
      logger.info('ℹ️ DATABASE_URL not set — running in local disk persistence mode (data/store.json)');
      return false;
    }

    const provider = this.detectProvider(rawUrl);
    try {
      this.pool = new Pool(this.buildPoolConfig(rawUrl));
      this.pool.on('error', (err) => {
        this.isConnected = false;
        this.lastError = err.message;
        logger.error('Cloud PostgreSQL pool error:', err.message);
      });

      await this.pool.query(`
        CREATE TABLE IF NOT EXISTS yaalu_store_snapshots (
          id TEXT PRIMARY KEY,
          payload JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);

      this.isConnected = true;
      this.lastError = null;
      logger.info(`☁️ Connected to Cloud PostgreSQL database (provider=${provider})`);
      return true;
    } catch (err: any) {
      this.isConnected = false;
      this.lastError = err.message;
      logger.error(`❌ Failed to connect to Cloud PostgreSQL (${provider}):`, err.message);
      if (this.pool) {
        await this.pool.end().catch(() => {});
        this.pool = null;
      }
      return false;
    }
  }

  public async loadSnapshot(): Promise<Record<string, any> | null> {
    if (!this.pool || !this.isConnected) return null;
    try {
      const result = await this.pool.query<{ payload: any }>(
        `SELECT payload FROM yaalu_store_snapshots WHERE id = 'main' LIMIT 1;`
      );
      if (!result.rows || result.rows.length === 0) {
        return null;
      }
      const payload = result.rows[0].payload;
      return typeof payload === 'string' ? JSON.parse(payload) : payload;
    } catch (err: any) {
      this.lastError = err.message;
      logger.error('Failed to read snapshot from Cloud PostgreSQL:', err.message);
      return null;
    }
  }

  public enqueueSave(snapshot: Record<string, any>): void {
    if (!this.pool || !this.isConnected) return;
    this.pendingSnapshot = snapshot;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.drainWrites();
    }, 200);
  }

  public async saveNow(snapshot: Record<string, any>): Promise<void> {
    if (!this.pool || !this.isConnected) return;
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    this.pendingSnapshot = snapshot;
    await this.drainWrites();
  }

  public async flushPending(): Promise<void> {
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    await this.drainWrites();
  }

  public async close(): Promise<void> {
    await this.flushPending();
    if (this.pool) {
      await this.pool.end().catch(() => {});
      this.pool = null;
    }
    this.isConnected = false;
  }

  private async drainWrites(): Promise<void> {
    if (this.activeWritePromise) {
      await this.activeWritePromise;
      if (this.pendingSnapshot) {
        return this.drainWrites();
      }
      return;
    }

    if (!this.pool || !this.pendingSnapshot) return;

    const run = async () => {
      while (this.pool && this.pendingSnapshot) {
        const snapshotToWrite = this.pendingSnapshot;
        this.pendingSnapshot = null;
        try {
          const jsonText = JSON.stringify(snapshotToWrite);
          await this.pool.query(
            `
            INSERT INTO yaalu_store_snapshots (id, payload, updated_at)
            VALUES ('main', $1::jsonb, NOW())
            ON CONFLICT (id)
            DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW();
            `,
            [jsonText]
          );
          this.isConnected = true;
          this.lastSyncedAt = new Date().toISOString();
          this.lastError = null;
        } catch (err: any) {
          this.lastError = err.message;
          logger.error('Failed to sync snapshot to Cloud PostgreSQL:', err.message);
        }
      }
    };

    this.activeWritePromise = run().finally(() => {
      this.activeWritePromise = null;
    });
    await this.activeWritePromise;
  }
}

export const cloudDb = new CloudPostgresAdapter();

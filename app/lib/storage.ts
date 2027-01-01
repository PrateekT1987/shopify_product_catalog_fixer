/**
 * Object storage behind one interface. S3-compatible via env (works with
 * AWS S3, Cloudflare R2, MinIO); in-memory for tests.
 *
 * Keys are immutable by convention: every write uses a fresh key (hash- or
 * timestamp-based), never an overwrite.
 */
import { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } from "@aws-sdk/client-s3";
import { assertSecureStorageEndpoint } from "./infra-security";

export interface ObjectStore {
  put(key: string, bytes: Buffer | Uint8Array, contentType: string): Promise<void>;
  get(key: string): Promise<Buffer>;
  exists(key: string): Promise<boolean>;
}

class S3ObjectStore implements ObjectStore {
  private client: S3Client;
  private bucket: string;

  constructor(env: NodeJS.ProcessEnv) {
    // Fail closed in production if a custom object-storage endpoint is not HTTPS.
    assertSecureStorageEndpoint(env.STORAGE_ENDPOINT);
    this.bucket = env.STORAGE_BUCKET ?? "";
    if (!this.bucket) throw new Error("STORAGE_BUCKET is required for the s3 storage driver");
    this.client = new S3Client({
      endpoint: env.STORAGE_ENDPOINT || undefined,
      region: env.STORAGE_REGION || "us-east-1",
      forcePathStyle: Boolean(env.STORAGE_ENDPOINT), // MinIO and most on-prem S3 clones
      credentials: {
        accessKeyId: env.STORAGE_ACCESS_KEY_ID ?? "",
        secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY ?? "",
      },
    });
  }

  async put(key: string, bytes: Buffer | Uint8Array, contentType: string): Promise<void> {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: bytes,
      ContentType: contentType,
    }));
  }

  async get(key: string): Promise<Buffer> {
    const out = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    const body = out.Body as { transformToByteArray(): Promise<Uint8Array> } | undefined;
    if (!body) throw new Error(`empty object at ${key}`);
    return Buffer.from(await body.transformToByteArray());
  }

  async exists(key: string): Promise<boolean> {
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return true;
    } catch {
      return false;
    }
  }
}

/** In-memory store for tests. */
export class MemoryObjectStore implements ObjectStore {
  private map = new Map<string, Buffer>();

  async put(key: string, bytes: Buffer | Uint8Array): Promise<void> {
    this.map.set(key, Buffer.from(bytes));
  }
  async get(key: string): Promise<Buffer> {
    const buf = this.map.get(key);
    if (!buf) throw new Error(`missing object at ${key}`);
    return buf;
  }
  async exists(key: string): Promise<boolean> {
    return this.map.has(key);
  }
  get size(): number {
    return this.map.size;
  }
}

let instance: ObjectStore | null = null;

export function getObjectStore(): ObjectStore {
  if (!instance) {
    const driver = process.env.STORAGE_DRIVER ?? "s3";
    instance = driver === "memory" ? new MemoryObjectStore() : new S3ObjectStore(process.env);
  }
  return instance;
}

/** Test hook. */
export function setObjectStore(store: ObjectStore): void {
  instance = store;
}

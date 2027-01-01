import { createHash } from "crypto";
import { Injectable, Logger, Optional, type OnModuleInit } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { CreateBucketCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import type { Readable } from "stream";
import type { AppConfig } from "../../config/configuration";
import { PrismaService } from "../../prisma/prisma.service";
import type {
  HeadObjectResult,
  PresignedUploadInstruction,
  StorageOperationOptions,
  StorageProvider,
} from "./storage-provider.interface";
import { buildAttachmentContentDisposition } from "./content-disposition.util";

async function streamToBuffer(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * MinIO implementation, built on the standard S3 API surface — S3 POST
 * policies, HeadObject, ranged GetObject, presigned GetObject, are all
 * plain S3 operations MinIO implements natively. A real S3-compatible
 * provider (AWS S3, Cloudflare R2, other) uses this exact same class with
 * different endpoint/forcePathStyle config — see Module 1D Engineering
 * Plan §4/§7: the CODE implementation is shared; only the deployment-time
 * config (and the `MediaStorageProviderIdentity` stamped onto each row)
 * differs.
 */
@Injectable()
export class MinioStorageProvider implements StorageProvider, OnModuleInit {
  private readonly logger = new Logger(MinioStorageProvider.name);
  private readonly client: S3Client;
  // Presigning-only client. Identical credentials/path-style, but built
  // against `storage.publicEndpoint` when configured — the host a real
  // browser can actually reach, distinct from `storage.endpoint` (the
  // fast internal address the API server itself uses for every other S3
  // operation, e.g. the Docker Compose service name on staging). Falls
  // back to reusing `client` when unset, so every environment that
  // never sets STORAGE_PUBLIC_ENDPOINT (local dev, CI) is byte-for-byte
  // unchanged.
  private readonly presignClient: S3Client;
  private readonly bucket: string;
  private readonly healthCheckUrl: string;

  /** objectKey -> bucket, for objects known to live outside this process's own bucket. Bounded. */
  private readonly foreignBucketByKey = new Map<string, string>();

  constructor(
    private readonly config: ConfigService<AppConfig, true>,
    @Optional() private readonly prisma?: PrismaService,
  ) {
    const storage = this.config.get("storage", { infer: true });
    const protocol = storage.useSsl ? "https" : "http";
    const endpoint = `${protocol}://${storage.endpoint}:${storage.port}`;
    this.bucket = storage.bucket;
    this.healthCheckUrl = `${endpoint}/minio/health/live`;
    const credentials = { accessKeyId: storage.accessKey, secretAccessKey: storage.secretKey };
    this.client = new S3Client({
      endpoint,
      region: "us-east-1", // MinIO ignores region but the SDK requires one
      credentials,
      forcePathStyle: true, // required for MinIO; harmless for most S3-compatible providers
    });
    this.presignClient = storage.publicEndpoint
      ? new S3Client({ endpoint: storage.publicEndpoint, region: "us-east-1", credentials, forcePathStyle: true })
      : this.client;
  }

  /**
   * Neither the local Docker Compose stack nor a fresh CI run creates the
   * configured bucket anywhere — MinIO doesn't auto-create one. Idempotent
   * self-provisioning at bootstrap, mirroring the same "the app ensures
   * its own prerequisites" spirit as `postinstall: prisma generate` —
   * every environment that boots this module (local dev, e2e locally, e2e
   * in CI) gets a working bucket with no separate manual step.
   */
  async onModuleInit(): Promise<void> {
    try {
      await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      this.logger.log(`Created storage bucket "${this.bucket}".`);
    } catch (error) {
      const name = (error as { name?: string })?.name;
      if (name === "BucketAlreadyOwnedByYou" || name === "BucketAlreadyExists") return;
      this.logger.warn(`Could not ensure storage bucket "${this.bucket}" exists: ${(error as Error).message}`);
    }
  }

  async createUploadInstruction(input: {
    key: string;
    declaredContentType: string;
    minSizeBytes: number;
    maxSizeBytes: number;
    expiresInSeconds: number;
  }): Promise<PresignedUploadInstruction> {
    const { url, fields } = await createPresignedPost(this.presignClient, {
      Bucket: this.bucket,
      Key: input.key,
      Conditions: [
        ["content-length-range", input.minSizeBytes, input.maxSizeBytes],
        ["eq", "$Content-Type", input.declaredContentType],
      ],
      Fields: {
        "Content-Type": input.declaredContentType,
      },
      Expires: input.expiresInSeconds,
    });
    return {
      method: "POST",
      url,
      fields,
      expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000),
    };
  }

  /**
   * Audit remediation — which bucket an EXISTING object lives in.
   *
   * The API and the workers are deployed with different bucket names, and
   * every MediaAsset row records the bucket it was actually written to.
   * Always using this process's own bucket meant a worker-produced asset
   * (a rendered video, a generated image) could not be downloaded through
   * the API.
   *
   * The configured bucket is checked first (one HEAD) and used whenever
   * the object is there — the pre-existing behaviour. Only when it is not
   * is the asset's recorded bucket used instead. New uploads always go to
   * the configured bucket.
   */
  private async resolveObjectBucket(key: string): Promise<string> {
    const cached = this.foreignBucketByKey.get(key);
    if (cached) return cached;
    if (!this.prisma) return this.bucket;
    try {
      await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return this.bucket;
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (!(e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404)) return this.bucket;
    }
    try {
      const asset = await this.prisma.mediaAsset.findUnique({ where: { objectKey: key }, select: { bucket: true } });
      if (asset?.bucket && asset.bucket !== this.bucket) {
        if (this.foreignBucketByKey.size >= 2_000) this.foreignBucketByKey.clear();
        this.foreignBucketByKey.set(key, asset.bucket);
        return asset.bucket;
      }
    } catch (error) {
      this.logger.warn(`Could not resolve the bucket for an object key; using the configured bucket (${(error as Error).message}).`);
    }
    return this.bucket;
  }

  async putObject(input: { key: string; body: Buffer; contentType: string }, options?: StorageOperationOptions): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: input.key, Body: input.body, ContentType: input.contentType }),
      { abortSignal: options?.signal },
    );
  }

  async headObject(key: string, options?: StorageOperationOptions): Promise<HeadObjectResult> {
    const bucket = await this.resolveObjectBucket(key);
    try {
      const result = await this.client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
        abortSignal: options?.signal,
      });
      return {
        exists: true,
        reportedSizeBytes: result.ContentLength,
        reportedContentType: result.ContentType,
        etag: result.ETag,
      };
    } catch (error) {
      if (this.isNotFound(error)) return { exists: false };
      throw error;
    }
  }

  async inspectObjectPrefix(key: string, maxBytes: number, options?: StorageOperationOptions): Promise<Buffer> {
    const bucket = await this.resolveObjectBucket(key);
    const result = await this.client.send(
      new GetObjectCommand({ Bucket: bucket, Key: key, Range: `bytes=0-${maxBytes - 1}` }),
      { abortSignal: options?.signal },
    );
    if (!result.Body) return Buffer.alloc(0);
    return streamToBuffer(result.Body as Readable);
  }

  async computeSha256(key: string, options?: StorageOperationOptions): Promise<string> {
    const bucket = await this.resolveObjectBucket(key);
    const result = await this.client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: options?.signal,
    });
    if (!result.Body) throw new Error(`computeSha256: object ${key} has no body`);
    const hash = createHash("sha256");
    for await (const chunk of result.Body as Readable) {
      hash.update(chunk as Buffer);
    }
    return hash.digest("hex");
  }

  async createPresignedDownloadUrl(input: {
    key: string;
    expiresInSeconds: number;
    downloadFilename?: string;
  }): Promise<{ downloadUrl: string; expiresAt: Date }> {
    const bucket = await this.resolveObjectBucket(input.key);
    const command = new GetObjectCommand({
      Bucket: bucket,
      Key: input.key,
      ResponseContentDisposition: input.downloadFilename ? buildAttachmentContentDisposition(input.downloadFilename) : undefined,
    });
    const downloadUrl = await getSignedUrl(this.presignClient, command, { expiresIn: input.expiresInSeconds });
    return { downloadUrl, expiresAt: new Date(Date.now() + input.expiresInSeconds * 1000) };
  }

  async deleteObject(key: string, options?: StorageOperationOptions): Promise<void> {
    const bucket = await this.resolveObjectBucket(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: options?.signal });
  }

  async healthCheck(): Promise<{ healthy: boolean; detail?: string }> {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 2000);
      const response = await fetch(this.healthCheckUrl, { signal: controller.signal });
      clearTimeout(timeout);
      if (response.ok) return { healthy: true };
      return { healthy: false, detail: `MinIO health endpoint returned ${response.status}` };
    } catch (error) {
      this.logger.warn(`Storage (MinIO) health check failed: ${(error as Error).message}`);
      return { healthy: false, detail: (error as Error).message };
    }
  }

  private isNotFound(error: unknown): boolean {
    const name = (error as { name?: string })?.name;
    const statusCode = (error as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    return name === "NotFound" || name === "NoSuchKey" || statusCode === 404;
  }
}

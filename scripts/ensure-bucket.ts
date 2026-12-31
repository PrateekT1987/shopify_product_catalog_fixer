/**
 * Creates the configured storage bucket if it does not exist (dev convenience
 * for docker-compose s3mock / fresh S3-compatible endpoints). Run: npm run storage:init
 */
import "./env";

import path from "node:path";
import { fileURLToPath } from "node:url";
import { S3Client, CreateBucketCommand, HeadBucketCommand } from "@aws-sdk/client-s3";

export async function ensureBucket(env: NodeJS.ProcessEnv = process.env): Promise<"exists" | "created"> {
  const bucket = env.STORAGE_BUCKET ?? "";
  if (!bucket) throw new Error("STORAGE_BUCKET is required");
  const client = new S3Client({
    endpoint: env.STORAGE_ENDPOINT || undefined,
    region: env.STORAGE_REGION || "us-east-1",
    forcePathStyle: Boolean(env.STORAGE_ENDPOINT),
    credentials: {
      accessKeyId: env.STORAGE_ACCESS_KEY_ID ?? "",
      secretAccessKey: env.STORAGE_SECRET_ACCESS_KEY ?? "",
    },
  });
  try {
    await client.send(new HeadBucketCommand({ Bucket: bucket }));
    return "exists";
  } catch {
    await client.send(new CreateBucketCommand({ Bucket: bucket }));
    return "created";
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  ensureBucket()
    .then((result) => {
      console.log(`bucket "${process.env.STORAGE_BUCKET}" ${result}`);
    })
    .catch((error) => {
      console.error("ensure-bucket failed:", error instanceof Error ? error.message : error);
      process.exit(1);
    });
}

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // @aws-sdk/checksums ships extensionless ESM imports that Node cannot load
    // when Vitest externalizes it; inline the SDK so Vite resolves them.
    server: { deps: { inline: [/@aws-sdk\//] } },
  },
});

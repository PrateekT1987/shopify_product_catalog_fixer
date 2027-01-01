import { PrismaClient } from "@prisma/client";
import { assertSecureDatabaseUrl } from "./lib/infra-security";

// Fail closed in production if the database connection is not TLS-protected.
assertSecureDatabaseUrl(process.env.DATABASE_URL);

declare global {
  // eslint-disable-next-line no-var
  var prismaGlobal: PrismaClient;
}

if (process.env.NODE_ENV !== "production") {
  if (!global.prismaGlobal) {
    global.prismaGlobal = new PrismaClient();
  }
}

const prisma = global.prismaGlobal ?? new PrismaClient();

export default prisma;

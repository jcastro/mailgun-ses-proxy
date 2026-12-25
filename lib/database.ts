import "dotenv/config";
import { PrismaClient } from "./generated";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";

// Next routes and the custom worker server are built separately but share a
// process. Construct one pool per process, not one per bundle.
const runtime = globalThis as typeof globalThis & { mailProxyPrisma?: PrismaClient }

function createClient() {
    const url = (process.env.DATABASE_URL || "").replace(/^mysql:/, "mariadb:")
    return new PrismaClient({ adapter: new PrismaMariaDb(url) })
}

export const prisma = process.env.NODE_ENV === "test"
    ? createClient()
    : (runtime.mailProxyPrisma ??= createClient())

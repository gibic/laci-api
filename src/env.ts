import z from "zod";
import { parseTrustedProxies } from "./middleware/rateLimit";

export const DEFAULT_DB_PATH = "./data/laci.db";

const EnvSchema = z.object({
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET must be at least 32 characters long"),
  DATABASE_URL: z.string().min(1).default(DEFAULT_DB_PATH),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  // Comma-separated proxy IPs or CIDR ranges. Empty or unset: off.
  TRUSTED_PROXY: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (!value?.trim()) return undefined;
      try {
        return parseTrustedProxies(value);
      } catch (err) {
        ctx.addIssue({ code: "custom", message: (err as Error).message });
        return z.NEVER;
      }
    }),
  TRUSTED_PROXY_HEADER: z.preprocess(
    (v) => (typeof v === "string" && v.trim() === "" ? undefined : v),
    z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[!#$%&'*+.^_`|~0-9a-z-]+$/, "must be a header name")
      .default("x-forwarded-for"),
  ),
});

export type AppConfig = z.infer<typeof EnvSchema>;

export function loadEnv(
  source: Record<string, string | undefined> = process.env,
): AppConfig {
  const result = EnvSchema.safeParse(source);

  if (!result.success) {
    const problems = result.error.issues.map(
      (i) => `- ${i.path.join(".")}: ${i.message}`,
    );
    console.error(`Invalid environment variables: \n${problems.join("\n")}`);
    process.exit(1);
  }
  return result.data;
}

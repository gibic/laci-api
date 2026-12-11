import z from "zod";

export const DEFAULT_DB_PATH = "./data/laci.db";

const EnvSchema = z.object({
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET must be at least 32 characters long"),
  DATABASE_URL: z.string().min(1).default(DEFAULT_DB_PATH),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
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

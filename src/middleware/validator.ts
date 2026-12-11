import { zValidator } from "@hono/zod-validator";
import type { ValidationTargets } from "hono";
import type z from "zod";
import { AppError } from "../errors";

export const validate = <
  Target extends keyof ValidationTargets,
  Schema extends z.ZodType,
>(
  target: Target,
  schema: Schema,
) => {
  return zValidator(target, schema, (result) => {
    if (!result.success) {
      throw new AppError(
        "validation_failed",
        result.error.issues[0]?.message ?? "Invalid request",
      );
    }
  });
};

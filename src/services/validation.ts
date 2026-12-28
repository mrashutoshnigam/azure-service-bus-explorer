import { InputValidationError } from "./errors";

/**
 * Throws {@link InputValidationError} unless `value` is an integer within [min, max].
 * @param name Field name used in the error message.
 */
export function assertIntInRange(name: string, value: number, min: number, max: number): void {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new InputValidationError(`${name} must be an integer between ${min} and ${max} (got ${value}).`);
  }
}

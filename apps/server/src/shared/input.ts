export class ReaderError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function boundedText(input: unknown, name: string, max: number, emptyAllowed = false) {
  if (typeof input !== 'string' || input.length > max || (!emptyAllowed && !input.length)) {
    throw new ReaderError(422, `${name} 不符合输入约束`)
  }
  return input
}

export function boundedInt(input: unknown, name: string, min: number, max: number, parseString = false) {
  const value = parseString && typeof input === 'string' && /^[+-]?\d+$/.test(input) ? Number(input) : input
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new ReaderError(422, `${name} 必须是 ${min} 到 ${max} 之间的整数`)
  }
  return value
}

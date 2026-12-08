/** Decibéis (0 = volume máximo) para amplitude linear, e de volta. */
export const dbToLinear = (db: number) => 10 ** (db / 20);
export const linearToDb = (linear: number) => (linear > 0 ? 20 * Math.log10(linear) : -Infinity);

/**
 * 纯文本小工具（不碰数据库、不读环境变量）。
 *
 * 单独成文件是为了让纯函数层（如图谱派生）也能用，而不被迫连带
 * `titles.ts → db.ts` 把主库打开。
 */

/** 按字符截断（中文按字，避免 slice 把 emoji 切开）。 */
export function clipChars(input: string, max: number): string {
  const chars = Array.from(String(input ?? '').trim());
  if (chars.length <= max) return chars.join('');
  return `${chars.slice(0, max).join('')}…`;
}

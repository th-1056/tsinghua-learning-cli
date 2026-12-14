// 输出格式化：时间、剩余时间、HTML 转纯文本、截断。
import * as cheerio from 'cheerio';

// 按约定统一用新加坡时区（UTC+8，与北京时间一致，无夏令时）
const TZ = 'Asia/Singapore';

const parts = (d: Date) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('zh-CN', {
      timeZone: TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );

/** 2026-12-14 09:05 */
export function fmtTime(d?: Date): string {
  if (!d || Number.isNaN(d.getTime())) return '';
  const p = parts(d);
  return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
}

/** 距离截止的剩余时间：“还剩 2 天 3 小时”“还剩 45 分钟”“已截止” */
export function fmtRemaining(deadline: Date, now = new Date()): string {
  let ms = deadline.getTime() - now.getTime();
  if (ms <= 0) return '已截止';
  const day = Math.floor(ms / 86_400_000);
  ms -= day * 86_400_000;
  const hour = Math.floor(ms / 3_600_000);
  ms -= hour * 3_600_000;
  const min = Math.floor(ms / 60_000);
  if (day > 0) return `还剩 ${day} 天 ${hour} 小时`;
  if (hour > 0) return `还剩 ${hour} 小时 ${min} 分钟`;
  return `还剩 ${min} 分钟`;
}

/** 公告、作业说明是 HTML，转成适合终端阅读的纯文本 */
export function htmlToText(html?: string): string {
  if (!html) return '';
  const $ = cheerio.load(html);
  $('br').replaceWith('\n');
  $('p, div, li, tr, h1, h2, h3, h4').each((_, el) => {
    $(el).append('\n');
  });
  return $.root()
    .text()
    .replace(/ /g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** 按显示宽度截断（中文算 2 列），超出部分用 … 表示 */
export function truncate(s: string, max: number): string {
  let w = 0;
  let out = '';
  for (const ch of s) {
    const cw = /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
    if (w + cw > max - 1) return out + '…';
    w += cw;
    out += ch;
  }
  return out;
}

// 下载：thu download [课程]
//
// 能下载三类内容（-t 选择，默认只下课程文件）：
//   files     课程文件     <根目录>/<学期>/<课程>/<分类>/<文件名>.<扩展名>
//   homework  作业附件     <根目录>/<学期>/<课程>/作业/<作业标题>/<附件名>
//             其中老师的题目附件保持原名，参考答案加“答案-”，我交的加“我的提交-”，批改附件加“批改-”
//   notices   公告附件     <根目录>/<学期>/<课程>/公告附件/<公告标题>/<附件名>
// 根目录优先级：-o 参数 > 环境变量 THU_DOWNLOAD_DIR > ~/Downloads/网络学堂
//
// 增量规则靠根目录下的清单文件 .thu-download.json（条目 key → 版本、大小、路径）：
//   - 课程文件的“版本”是上传时间；附件没有上传时间，用附件 ID（老师换了附件，ID 就会变）
//   - 清单里有、版本没变、本地文件还在 → 跳过
//   - 版本变了 → 本地文件没被改过就覆盖；改过（比如你做了批注）就另存为“xxx (更新 日期).pdf”
//   - 清单里没有、但同名文件已存在：大小一致（附件不知道确切大小，同名即视为一致）就收编进清单；
//     不一致就另存为“xxx (1).pdf”，不覆盖你的文件
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Command } from 'commander';
import { decodeHTML } from 'entities';
import { ContentType, type CourseInfo, type Learn2018Helper, type RemoteFile } from 'thu-learn-lib';
import { CliError, getHelper } from './client.js';
import { courseName, resolveCourses } from './courses.js';
import { fmtTime } from './format.js';
import { fetchContent } from './query.js';

const MANIFEST = '.thu-download.json';
const CONCURRENCY = 3;

interface ManifestEntry {
  path: string; // 相对根目录
  version: string;
  size: number; // 下载完成时的本地字节数
  downloadedAt: string;
}
export type Manifest = Record<string, ManifestEntry>;

/** 一个待考虑的下载条目（课程文件或附件统一成这个形状） */
interface Item {
  key: string; // 清单里的键：课程文件用文件 ID，附件加类型前缀
  ids: string[]; // --id 能匹配的 ID
  version: string;
  versionDate?: Date; // 另存新版本时文件名里用的日期
  course: CourseInfo;
  dir: string[]; // 课程目录下的子目录
  name: string; // 含扩展名
  url: string;
  exactSize?: number; // 服务器给出的精确字节数（只有课程文件有）
  approxSize: number; // 用于估算总量
  isNew: boolean;
  searchText: string; // -k 关键词匹配的文本
}

type Kind = 'files' | 'homework' | 'notices';

export function defaultDownloadDir(): string {
  return process.env.THU_DOWNLOAD_DIR || join(homedir(), 'Downloads', '网络学堂');
}

/** Windows 文件名不允许 <>:"/\|?* 和控制字符，也不能以点或空格结尾，不能是 CON、NUL 这类保留名 */
export function safeName(s: string): string {
  // 网络学堂有些名字带着没解码的 HTML 实体（&ldquo; &mdash; 等），先还原成字符
  let n = decodeHTML(s).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').replace(/[. ]+$/g, '').trim();
  if (!n) n = '_';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\..*)?$/i.test(n)) n = '_' + n;
  // 单个路径段太长时截断，避免撞上 Windows 路径长度限制
  if (n.length > 80) n = n.slice(0, 80).trim();
  return n;
}

/** 附件名保留扩展名的前提下做安全化 */
function safeFileName(name: string): string {
  const m = decodeHTML(name).match(/^(.*?)(\.[A-Za-z0-9]{1,8})?$/)!;
  return safeName(m[1] || name) + (m[2] ?? '');
}

/** 在扩展名前插入后缀：a.pdf → a (1).pdf */
function withSuffix(path: string, suffix: string): string {
  const m = path.match(/^(.*?)(\.[^.\\/]+)?$/)!;
  return `${m[1]} (${suffix})${m[2] ?? ''}`;
}

/** “2.00M”“512K”这类大小描述换算成字节，只用来估算 */
function parseSize(s?: string): number {
  const m = s?.trim().match(/^([\d.]+)\s*([KMGT]?)B?$/i);
  if (!m) return 0;
  const unit = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[m[2].toUpperCase() as '' | 'K'] ?? 1;
  return Math.round(Number(m[1]) * unit);
}

const fileSize = async (p: string) => (await stat(p).catch(() => null))?.size ?? null;

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function parseKinds(s: string): Set<Kind> {
  const map: Record<string, Kind[]> = {
    file: ['files'], files: ['files'], 文件: ['files'],
    hw: ['homework'], homework: ['homework'], 作业: ['homework'],
    notice: ['notices'], notices: ['notices'], 公告: ['notices'],
    all: ['files', 'homework', 'notices'], 全部: ['files', 'homework', 'notices'],
  };
  const kinds = new Set<Kind>();
  for (const part of s.split(/[,，\s]+/).filter(Boolean)) {
    const k = map[part.toLowerCase()];
    if (!k) throw new CliError(`不认识的下载类型“${part}”，可选：files、homework（hw）、notices、all`);
    k.forEach((x) => kinds.add(x));
  }
  return kinds;
}

/** 按所选类型拉取内容，统一转成 Item */
async function collectItems(helper: Learn2018Helper, courses: CourseInfo[], kinds: Set<Kind>): Promise<Item[]> {
  const items: Item[] = [];
  const [files, homework, notices] = await Promise.all([
    kinds.has('files') ? fetchContent(helper, courses, ContentType.FILE) : [],
    kinds.has('homework') ? fetchContent(helper, courses, ContentType.HOMEWORK) : [],
    kinds.has('notices') ? fetchContent(helper, courses, ContentType.NOTIFICATION) : [],
  ]);

  for (const { course, item: f } of files) {
    const ext = (f.fileType || '').trim().toLowerCase();
    const title = safeName(f.title);
    items.push({
      key: f.id,
      ids: [f.id, f.fileId],
      version: f.uploadTime.toISOString(),
      versionDate: f.uploadTime,
      course,
      dir: [safeName(f.category?.title || '未分类')],
      name: ext && !title.toLowerCase().endsWith('.' + ext) ? `${title}.${ext}` : title,
      url: f.downloadUrl,
      exactSize: f.rawSize,
      approxSize: f.rawSize,
      isNew: f.isNew,
      searchText: [f.title, f.description, f.category?.title].join(' '),
    });
  }

  const attachment = (
    kind: string,
    course: CourseInfo,
    dir: string[],
    prefix: string,
    a: RemoteFile | undefined,
    parentTitle: string,
    isNew: boolean,
  ) => {
    if (!a?.downloadUrl) return;
    items.push({
      key: `${kind}:${a.id}`,
      ids: [a.id],
      version: a.id,
      course,
      dir,
      name: safeFileName(prefix + a.name),
      url: a.downloadUrl,
      approxSize: parseSize(a.size),
      isNew,
      searchText: `${parentTitle} ${a.name}`,
    });
  };

  for (const { course, item: h } of homework) {
    const dir = ['作业', safeName(h.title)];
    const isNew = !h.submitted;
    attachment('hw', course, dir, '', h.attachment, h.title, isNew);
    attachment('hw-answer', course, dir, '答案-', h.answerAttachment, h.title, isNew);
    attachment('hw-submitted', course, dir, '我的提交-', h.submittedAttachment, h.title, isNew);
    attachment('hw-grade', course, dir, '批改-', h.gradeAttachment, h.title, isNew);
  }
  for (const { course, item: n } of notices) {
    attachment('notice', course, ['公告附件', safeName(n.title)], '', n.attachment, n.title, !n.hasRead);
  }
  return items;
}

export async function loadManifest(root: string): Promise<Manifest> {
  try {
    return JSON.parse(await readFile(join(root, MANIFEST), 'utf8')) as Manifest;
  } catch {
    return {};
  }
}

async function saveManifest(root: string, manifest: Manifest): Promise<void> {
  await mkdir(root, { recursive: true });
  await writeFile(join(root, MANIFEST), JSON.stringify(manifest, null, 2), 'utf8');
}

interface Task {
  item: Item;
  target: string; // 绝对路径
  reason: string; // 为什么要下：新文件 / 老师更新 / 本地缺失 …
}

/** 根据清单和本地文件状态，决定每个条目是下载、跳过还是另存 */
async function plan(
  root: string,
  semester: string,
  items: Item[],
  manifest: Manifest,
  force: boolean,
): Promise<{ tasks: Task[]; skipped: number; adopted: number; existing: { item: Item; path: string }[] }> {
  const tasks: Task[] = [];
  const existing: { item: Item; path: string }[] = [];
  const taken = new Set<string>(); // 本次计划里已占用的路径，避免同名文件互相覆盖
  let skipped = 0;
  let adopted = 0;
  const claim = (p: string) => {
    let candidate = p;
    for (let i = 2; taken.has(candidate.toLowerCase()); i++) candidate = withSuffix(p, String(i));
    taken.add(candidate.toLowerCase());
    return candidate;
  };

  for (const it of items) {
    const entry = manifest[it.key];
    if (entry) {
      const abs = join(root, entry.path);
      const local = await fileSize(abs);
      taken.add(abs.toLowerCase());
      if (!force && local !== null && entry.version === it.version) {
        skipped++;
        existing.push({ item: it, path: abs });
        continue;
      }
      if (local === null) {
        tasks.push({ item: it, target: abs, reason: '本地缺失' });
      } else if (force || local === entry.size) {
        tasks.push({ item: it, target: abs, reason: force ? '强制重下' : '老师更新' });
      } else {
        // 本地文件被改过（大小和下载时不同），不覆盖，另存新版本
        const day = fmtTime(it.versionDate ?? new Date()).slice(0, 10);
        tasks.push({ item: it, target: claim(withSuffix(abs, `更新 ${day}`)), reason: '老师更新（本地已修改，另存）' });
      }
      continue;
    }

    const base = join(root, safeName(semester), safeName(courseName(it.course)), ...it.dir, it.name);
    const local = await fileSize(base);
    if (local !== null && !taken.has(base.toLowerCase())) {
      const same = it.exactSize === undefined || local === it.exactSize;
      if (same && !force) {
        // 以前下载过（或者手动放进来的），记进清单即可
        taken.add(base.toLowerCase());
        manifest[it.key] = { path: relative(root, base), version: it.version, size: local, downloadedAt: new Date().toISOString() };
        adopted++;
        existing.push({ item: it, path: base });
        continue;
      }
      if (!force) {
        tasks.push({ item: it, target: claim(withSuffix(base, '1')), reason: '新文件（同名文件已存在，另存）' });
        continue;
      }
    }
    tasks.push({ item: it, target: claim(base), reason: '新文件' });
  }
  return { tasks, skipped, adopted, existing };
}

/** 下载到 .part 临时文件，完整收到后再改名，中途失败不会留下半截文件 */
async function downloadOne(helper: Learn2018Helper, t: Task): Promise<number> {
  const res = await helper.fetchWithToken(t.item.url);
  const type = res.headers.get('content-type') ?? '';
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
  if (type.includes('text/html')) {
    await res.body.cancel();
    throw new Error('服务器返回了网页而不是文件（可能登录失效或文件已被删除）');
  }
  await mkdir(dirname(t.target), { recursive: true });
  const part = t.target + '.part';
  try {
    await pipeline(Readable.fromWeb(res.body as any), createWriteStream(part));
    await rename(part, t.target);
  } catch (e) {
    await rm(part, { force: true });
    throw e;
  }
  return (await stat(t.target)).size;
}

export interface DownloadOptions {
  course?: string;
  type?: string; // files / homework / notices / all，逗号分隔
  semester?: string;
  out?: string;
  newOnly?: boolean;
  search?: string;
  ids?: string[];
  dryRun?: boolean;
  force?: boolean;
}

export interface DownloadEntry {
  id: string; // 文件 ID 或附件 ID
  kind: 'file' | 'homework' | 'notice';
  course: string;
  path: string; // 本地绝对路径
  status: 'downloaded' | 'up-to-date' | 'planned' | 'failed';
  reason?: string;
  size?: number;
  error?: string;
}

export interface DownloadResult {
  semester: string;
  root: string;
  matched: number;
  downloaded: number;
  failed: number;
  upToDate: number;
  bytes: number;
  entries: DownloadEntry[];
}

const kindOf = (key: string): DownloadEntry['kind'] =>
  key.startsWith('notice:') ? 'notice' : key.startsWith('hw') ? 'homework' : 'file';
const idOf = (key: string) => (key.includes(':') ? key.slice(key.indexOf(':') + 1) : key);

/**
 * 下载的核心流程，CLI 和 MCP 共用。log 用来输出进度：CLI 打到终端，
 * MCP 走 stdio 协议，stdout 不能混进别的内容，所以 MCP 传一个写 stderr 的函数。
 */
export async function runDownload(
  helper: Learn2018Helper,
  opts: DownloadOptions,
  log: (line: string) => void = () => {},
): Promise<DownloadResult> {
  const kinds = parseKinds(opts.type ?? 'files');
  const root = opts.out ?? defaultDownloadDir();
  const { semester, courses } = await resolveCourses(helper, opts.course, opts.semester);
  const k = opts.search?.trim().toLowerCase();
  const ids = opts.ids?.length ? new Set(opts.ids) : null;
  const items = (await collectItems(helper, courses, kinds)).filter(
    (it) =>
      (!opts.newOnly || it.isNew) &&
      (!ids || it.ids.some((id) => ids.has(id))) &&
      (!k || it.searchText.toLowerCase().includes(k)),
  );
  if (ids && items.length === 0) throw new CliError('没有找到指定 ID 的文件或附件（附件需要把类型设为 homework、notices 或 all）。');

  const manifest = await loadManifest(root);
  const { tasks, skipped, adopted, existing } = await plan(root, semester, items, manifest, Boolean(opts.force));
  const total = tasks.reduce((s, t) => s + t.item.approxSize, 0);
  const kindNames = { files: '课程文件', homework: '作业附件', notices: '公告附件' };
  log(
    `学期 ${semester}，${courses.length} 门课程，${[...kinds].map((x) => kindNames[x]).join('、')}共 ${items.length} 个：` +
      `待下载 ${tasks.length} 个（约 ${fmtBytes(total)}），已是最新 ${skipped + adopted} 个`,
  );
  log(`下载目录：${root}`);

  const entries: DownloadEntry[] = existing.map(({ item, path }) => ({
    id: idOf(item.key),
    kind: kindOf(item.key),
    course: courseName(item.course),
    path,
    status: 'up-to-date',
  }));
  const result: DownloadResult = {
    semester,
    root,
    matched: items.length,
    downloaded: 0,
    failed: 0,
    upToDate: skipped + adopted,
    bytes: 0,
    entries,
  };
  const entryOf = (t: Task, status: DownloadEntry['status']): DownloadEntry => ({
    id: idOf(t.item.key),
    kind: kindOf(t.item.key),
    course: courseName(t.item.course),
    path: t.target,
    status,
    reason: t.reason,
  });

  if (opts.dryRun) {
    for (const t of tasks) {
      log(`  [${t.reason}] ${relative(root, t.target)}  ${fmtBytes(t.item.approxSize)}`);
      entries.push({ ...entryOf(t, 'planned'), size: t.item.approxSize });
    }
    return result;
  }
  if (adopted) await saveManifest(root, manifest);
  if (!tasks.length) return result;

  let next = 0;
  const worker = async () => {
    while (next < tasks.length) {
      const t = tasks[next++];
      const label = relative(root, t.target);
      try {
        const size = await downloadOne(helper, t);
        manifest[t.item.key] = { path: label, version: t.item.version, size, downloadedAt: new Date().toISOString() };
        result.downloaded++;
        result.bytes += size;
        entries.push({ ...entryOf(t, 'downloaded'), size });
        log(`  ✔ [${result.downloaded + result.failed}/${tasks.length}] ${label}  ${fmtBytes(size)}${t.reason === '新文件' ? '' : `（${t.reason}）`}`);
      } catch (e) {
        result.failed++;
        const error = e instanceof Error ? e.message : String(e);
        entries.push({ ...entryOf(t, 'failed'), error });
        log(`  ✘ [${result.downloaded + result.failed}/${tasks.length}] ${label}：${error}`);
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, worker));
  } finally {
    // 即使中途出错或被打断，已完成的条目也记进清单，下次不重复下载
    await saveManifest(root, manifest);
  }
  log(`完成：下载 ${result.downloaded} 个（${fmtBytes(result.bytes)}），失败 ${result.failed} 个。`);
  return result;
}

export function registerDownloadCommand(program: Command): void {
  program
    .command('download')
    .alias('dl')
    .description('下载课程文件和作业/公告附件（增量：已下载且未更新的自动跳过）')
    .argument('[课程]', '课程 ID、课程号或课程名；省略则为本学期全部课程')
    .option('-t, --type <类型>', '下载什么：files、homework（hw）、notices，逗号分隔，或 all', 'files')
    .option('-s, --semester <学期>', '学期，例如 2025-2026-1')
    .option('-o, --out <目录>', `下载根目录（默认 ${defaultDownloadDir()}，可用环境变量 THU_DOWNLOAD_DIR 修改）`)
    .option('--new', '只下新的：未读文件、未交作业的附件、未读公告的附件')
    .option('-k, --search <关键词>', '按文件名、分类、作业或公告标题筛选')
    .option('--id <ID...>', '只下载指定 ID 的文件或附件（ID 见 thu files，或各命令的 --json 输出）')
    .option('--dry-run', '只列出将要下载的内容，不实际下载')
    .option('--force', '忽略清单，全部重新下载（会覆盖同名文件）')
    .action(
      async (
        course: string | undefined,
        opts: { type: string; semester?: string; out?: string; new?: boolean; search?: string; id?: string[]; dryRun?: boolean; force?: boolean },
      ) => {
        const helper = await getHelper();
        const r = await runDownload(
          helper,
          { ...opts, course, newOnly: opts.new, ids: opts.id },
          (line) => console.log(line),
        );
        if (r.failed) process.exitCode = 1;
      },
    );
}

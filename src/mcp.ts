// MCP 服务：thu mcp（stdio 传输），供 Claude Code 等 AI agent 调用。
//
// 设计要点：
// - 凭据只从系统凭据库读，工具参数里没有密码；未登录时让用户去终端运行 thu login。
// - 服务常驻，整个会话只登录一次，session 过期由 thu-learn-lib 用凭据自动重登。
// - 网络学堂上只有读操作；download 只往本机下载目录写文件；不提供提交作业等写操作。
// - stdio 协议占用 stdout，所以任何日志都只能写 stderr。
import { readFile, stat } from 'node:fs/promises';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ContentType, type CourseInfo, type Learn2018Helper } from 'thu-learn-lib';
import { decodeHTML } from 'entities';
import { unzipSync, strFromU8 } from 'fflate';
import { extractText, getDocumentProxy } from 'unpdf';
import { z } from 'zod';
import { explain, getHelper } from './client.js';
import { courseName, resolveCourses } from './courses.js';
import { defaultDownloadDir, loadManifest, runDownload } from './download.js';
import { fmtRemaining, fmtTime, htmlToText } from './format.js';
import { fetchContent } from './query.js';

// ---------- 登录复用 ----------
let helperPromise: Promise<Learn2018Helper> | null = null;
function helper(): Promise<Learn2018Helper> {
  if (!helperPromise) {
    helperPromise = getHelper().catch((e) => {
      helperPromise = null; // 失败了下次重试，不缓存错误
      throw e;
    });
  }
  return helperPromise;
}

// ---------- 返回值包装 ----------
type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };
const ok = (data: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown): ToolResult => ({ content: [{ type: 'text', text: `错误：${explain(e)}` }], isError: true });
const wrap =
  <A>(fn: (args: A) => Promise<unknown>) =>
  async (args: A): Promise<ToolResult> => {
    try {
      return ok(await fn(args));
    } catch (e) {
      return fail(e);
    }
  };

const courseRef = (c: CourseInfo) => ({ id: c.id, number: c.courseNumber, name: courseName(c), teacher: c.teacherName });
const preview = (s: string, n = 160) => (s.length > n ? s.slice(0, n) + '…' : s);

// ---------- 通用参数 ----------
const courseArg = z
  .string()
  .optional()
  .describe('课程：课程 ID、课程号或课程名，支持子串和按序缩写（如“抽代”匹配“抽象代数”）。省略表示本学期全部课程');
const semesterArg = z.string().optional().describe('学期 ID，如 2025-2026-1；省略为当前学期');
const limitArg = z.number().int().positive().optional().describe('最多返回多少条，默认 50');

// ---------- 文档读取 ----------
const TEXT_EXTS = new Set(['.txt', '.md', '.csv', '.json', '.py', '.m', '.tex', '.c', '.cpp', '.h', '.java', '.js', '.ts', '.html', '.xml', '.r', '.sql']);

/** “1-3,5” → [1,2,3,5] */
function parsePages(s?: string): number[] | undefined {
  if (!s) return undefined;
  const pages: number[] = [];
  for (const part of s.split(/[,，\s]+/).filter(Boolean)) {
    const m = part.match(/^(\d+)(?:-(\d+))?$/);
    if (!m) throw new Error(`页码格式不对：“${part}”，应类似 1-5,8`);
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    for (let p = Math.min(a, b); p <= Math.max(a, b); p++) pages.push(p);
  }
  return pages;
}

/** 从 Office XML 里取出文字：段落 → 换行，文字节点 → 文本 */
function officeXmlText(xml: string, paraTag: string, textTag: string): string {
  return xml
    .split(new RegExp(`</${paraTag}>`))
    .map((para) => [...para.matchAll(new RegExp(`<${textTag}(?:\\s[^>]*)?>([^<]*)</${textTag}>`, 'g'))].map((m) => decodeHTML(m[1])).join(''))
    .filter((line) => line.trim())
    .join('\n');
}

/** pptx/docx 本质是 zip 包，文字在 ppt/slides/slideN.xml 或 word/document.xml 里 */
function officeText(buf: Uint8Array, ext: string, wanted?: number[]) {
  const zip = unzipSync(buf, {
    filter: (f) => (ext === '.pptx' ? /^ppt\/slides\/slide\d+\.xml$/.test(f.name) : f.name === 'word/document.xml'),
  });
  if (ext === '.docx') {
    const xml = zip['word/document.xml'];
    return { text: xml ? officeXmlText(strFromU8(xml), 'w:p', 'w:t') : '', meta: {} };
  }
  const slides = Object.keys(zip)
    .map((name) => ({ n: Number(name.match(/slide(\d+)\.xml$/)![1]), name }))
    .sort((a, b) => a.n - b.n);
  const total = slides.length;
  const pick = wanted ? slides.filter((s) => wanted.includes(s.n)) : slides;
  const text = pick
    .map((s) => `--- 第 ${s.n} 张幻灯片 ---\n${officeXmlText(strFromU8(zip[s.name]), 'a:p', 'a:t')}`)
    .join('\n\n');
  return { text, meta: { totalSlides: total, slides: pick.length === total ? 'all' : pick.map((s) => s.n).join(',') } };
}

async function readDocument(absPath: string, pages: string | undefined, maxChars: number) {
  const ext = extname(absPath).toLowerCase();
  const size = (await stat(absPath)).size;
  let text: string;
  let meta: Record<string, unknown> = {};
  if (ext === '.pdf') {
    const pdf = await getDocumentProxy(new Uint8Array(await readFile(absPath)));
    const wanted = parsePages(pages);
    const { totalPages, text: perPage } = await extractText(pdf, { mergePages: false, pages: wanted });
    const nums = wanted?.filter((p) => p <= totalPages) ?? Array.from({ length: totalPages }, (_, i) => i + 1);
    text = perPage.map((t, i) => `--- 第 ${nums[i]} 页 ---\n${t.trim()}`).join('\n\n');
    meta = { totalPages, pages: nums.length === totalPages ? 'all' : nums.join(',') };
    if (!text.replace(/--- 第 \d+ 页 ---/g, '').trim()) {
      meta.note = '没有提取到文字，这个 PDF 可能是扫描件或手写稿（图片），需要 OCR 才能读取';
    }
  } else if (ext === '.pptx' || ext === '.docx') {
    const r = officeText(new Uint8Array(await readFile(absPath)), ext, parsePages(pages));
    text = r.text;
    meta = r.meta;
  } else if (ext === '.ipynb') {
    const nb = JSON.parse(await readFile(absPath, 'utf8'));
    text = (nb.cells ?? [])
      .map((c: any, i: number) => `--- cell ${i + 1} (${c.cell_type}) ---\n${[].concat(c.source ?? []).join('')}`)
      .join('\n\n');
  } else if (TEXT_EXTS.has(ext)) {
    text = await readFile(absPath, 'utf8');
  } else {
    throw new Error(`暂不支持读取 ${ext || '无扩展名'} 文件的文本（支持 PDF、pptx、docx、ipynb 和纯文本类文件；旧版 ppt/doc 请先另存为新格式）。文件位置：${absPath}`);
  }
  const truncated = text.length > maxChars;
  return { path: absPath, size, ...meta, truncated, text: truncated ? text.slice(0, maxChars) + '\n…（已截断，可用 pages 参数分段读取）' : text };
}

// ---------- 服务 ----------
export async function startMcpServer(): Promise<void> {
  const server = new McpServer(
    { name: 'thu-learn', version: '0.1.0' },
    {
      instructions:
        '清华大学网络学堂（learn.tsinghua.edu.cn）只读访问：学期、课程、课程文件、作业、公告的查询，' +
        '把课程文件或附件下载到本机，并读取已下载 PDF 等文档的文本。' +
        '工具里的“课程”参数接受课程名缩写；时间均为 UTC+8。若返回“请在终端运行 thu login”，说明需要用户本人登录，不要尝试代为输入密码。',
    },
  );
  const RO = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool(
    'list_semesters',
    { title: '列出学期', description: '列出所有学期 ID，并标出当前学期', inputSchema: {}, annotations: RO },
    wrap(async () => {
      const h = await helper();
      const [ids, cur] = await Promise.all([h.getSemesterIdList(), h.getCurrentSemester()]);
      return { current: cur.id, start: fmtTime(cur.startDate), end: fmtTime(cur.endDate), semesters: ids };
    }),
  );

  server.registerTool(
    'list_courses',
    { title: '列出课程', description: '列出某学期的全部课程（课程 ID、课程号、名称、教师、上课时间地点）', inputSchema: { semester: semesterArg }, annotations: RO },
    wrap(async ({ semester }: { semester?: string }) => {
      const { semester: sem, courses } = await resolveCourses(await helper(), undefined, semester);
      return { semester: sem, courses: courses.map((c) => ({ ...courseRef(c), timeAndLocation: c.timeAndLocation })) };
    }),
  );

  server.registerTool(
    'list_files',
    {
      title: '列出课程文件',
      description: '列出课程文件（课件、讲义等），按上传时间从新到旧。返回的 id 可用于 download 和 read_document',
      inputSchema: {
        course: courseArg,
        semester: semesterArg,
        new_only: z.boolean().optional().describe('只看未读的新文件'),
        search: z.string().optional().describe('按文件名、说明或分类筛选的关键词'),
        limit: limitArg,
      },
      annotations: RO,
    },
    wrap(async (a: { course?: string; semester?: string; new_only?: boolean; search?: string; limit?: number }) => {
      const h = await helper();
      const { semester, courses } = await resolveCourses(h, a.course, a.semester);
      const k = a.search?.toLowerCase();
      const rows = (await fetchContent(h, courses, ContentType.FILE))
        .filter(({ item }) => (!a.new_only || item.isNew) && (!k || [item.title, item.description, item.category?.title].some((s) => s?.toLowerCase().includes(k))))
        .sort((x, y) => y.item.uploadTime.getTime() - x.item.uploadTime.getTime());
      return {
        semester,
        total: rows.length,
        files: rows.slice(0, a.limit ?? 50).map(({ course, item }) => ({
          id: item.id,
          course: courseName(course),
          category: item.category?.title,
          title: item.title,
          description: item.description || undefined,
          type: item.fileType,
          size: item.size,
          uploaded: fmtTime(item.uploadTime),
          isNew: Boolean(item.isNew),
          important: Boolean(item.markedImportant) || undefined,
        })),
      };
    }),
  );

  server.registerTool(
    'list_homework',
    {
      title: '列出作业',
      description: '列出作业：未完成且还能交的排在前面（按截止时间从近到远），其余按截止时间从新到旧。含提交状态和成绩',
      inputSchema: {
        course: courseArg,
        semester: semesterArg,
        pending_only: z.boolean().optional().describe('只看还没交、且还能交的作业'),
        limit: limitArg,
      },
      annotations: RO,
    },
    wrap(async (a: { course?: string; semester?: string; pending_only?: boolean; limit?: number }) => {
      const h = await helper();
      const { semester, courses } = await resolveCourses(h, a.course, a.semester);
      const now = Date.now();
      const open = (x: { submitted: boolean; deadline: Date; lateSubmissionDeadline?: Date }) =>
        !x.submitted && Math.max(x.deadline.getTime(), x.lateSubmissionDeadline?.getTime() ?? 0) > now;
      const rows = (await fetchContent(h, courses, ContentType.HOMEWORK))
        .filter(({ item }) => !a.pending_only || open(item))
        .sort((x, y) => {
          const px = open(x.item) ? 0 : 1;
          const py = open(y.item) ? 0 : 1;
          if (px !== py) return px - py;
          return px === 0 ? x.item.deadline.getTime() - y.item.deadline.getTime() : y.item.deadline.getTime() - x.item.deadline.getTime();
        });
      return {
        semester,
        now: fmtTime(new Date()),
        total: rows.length,
        homework: rows.slice(0, a.limit ?? 50).map(({ course, item }) => ({
          id: item.id,
          course: courseName(course),
          title: item.title,
          deadline: fmtTime(item.deadline),
          remaining: item.submitted ? undefined : fmtRemaining(item.deadline),
          lateDeadline: item.lateSubmissionDeadline ? fmtTime(item.lateSubmissionDeadline) : undefined,
          submitted: item.submitted,
          submitTime: item.submitTime ? fmtTime(item.submitTime) : undefined,
          graded: item.graded,
          grade: item.grade ?? item.gradeLevel,
          hasAttachment: Boolean(item.attachment) || undefined,
        })),
      };
    }),
  );

  server.registerTool(
    'get_homework',
    {
      title: '作业详情',
      description: '查看一个作业的完整信息：作业说明、老师附件、参考答案、我的提交、成绩和评语。附件 id 可用于 download（type 设为 homework）',
      inputSchema: { id: z.string().describe('作业 ID（来自 list_homework）'), course: courseArg, semester: semesterArg },
      annotations: RO,
    },
    wrap(async (a: { id: string; course?: string; semester?: string }) => {
      const h = await helper();
      const { courses } = await resolveCourses(h, a.course, a.semester);
      const hit = (await fetchContent(h, courses, ContentType.HOMEWORK)).find(({ item }) => item.id === a.id);
      if (!hit) throw new Error(`没找到作业 ${a.id}`);
      const { course, item } = hit;
      const att = (x?: { id: string; name: string; size: string }) => (x ? { id: x.id, name: x.name, size: x.size } : undefined);
      return {
        course: courseRef(course),
        id: item.id,
        title: item.title,
        deadline: fmtTime(item.deadline),
        remaining: item.submitted ? undefined : fmtRemaining(item.deadline),
        lateDeadline: item.lateSubmissionDeadline ? fmtTime(item.lateSubmissionDeadline) : undefined,
        description: htmlToText(item.description) || undefined,
        attachment: att(item.attachment),
        submitted: item.submitted,
        submitTime: item.submitTime ? fmtTime(item.submitTime) : undefined,
        submittedContent: htmlToText(item.submittedContent) || undefined,
        submittedAttachment: att(item.submittedAttachment),
        graded: item.graded,
        grade: item.grade ?? item.gradeLevel,
        grader: item.graderName,
        gradeTime: item.gradeTime ? fmtTime(item.gradeTime) : undefined,
        gradeComment: htmlToText(item.gradeContent) || undefined,
        gradeAttachment: att(item.gradeAttachment),
        answer: htmlToText(item.answerContent) || undefined,
        answerAttachment: att(item.answerAttachment),
      };
    }),
  );

  server.registerTool(
    'list_notices',
    {
      title: '列出公告',
      description: '列出课程公告，按发布时间从新到旧，附正文摘要。全文用 get_notice',
      inputSchema: {
        course: courseArg,
        semester: semesterArg,
        unread_only: z.boolean().optional().describe('只看未读公告'),
        search: z.string().optional().describe('按标题或正文筛选的关键词'),
        limit: limitArg,
      },
      annotations: RO,
    },
    wrap(async (a: { course?: string; semester?: string; unread_only?: boolean; search?: string; limit?: number }) => {
      const h = await helper();
      const { semester, courses } = await resolveCourses(h, a.course, a.semester);
      const k = a.search?.toLowerCase();
      const rows = (await fetchContent(h, courses, ContentType.NOTIFICATION))
        .map((r) => ({ ...r, text: htmlToText(r.item.content) }))
        .filter(({ item, text }) => (!a.unread_only || !item.hasRead) && (!k || item.title.toLowerCase().includes(k) || text.toLowerCase().includes(k)))
        .sort((x, y) => y.item.publishTime.getTime() - x.item.publishTime.getTime());
      return {
        semester,
        total: rows.length,
        notices: rows.slice(0, a.limit ?? 50).map(({ course, item, text }) => ({
          id: item.id,
          course: courseName(course),
          title: item.title,
          publisher: item.publisher,
          published: fmtTime(item.publishTime),
          unread: !item.hasRead || undefined,
          important: item.markedImportant || undefined,
          attachment: item.attachment ? { id: item.attachment.id, name: item.attachment.name } : undefined,
          preview: preview(text),
        })),
      };
    }),
  );

  server.registerTool(
    'get_notice',
    {
      title: '公告全文',
      description: '查看一条公告的全文和附件信息。附件 id 可用于 download（type 设为 notices）',
      inputSchema: { id: z.string().describe('公告 ID（来自 list_notices）'), course: courseArg, semester: semesterArg },
      annotations: RO,
    },
    wrap(async (a: { id: string; course?: string; semester?: string }) => {
      const h = await helper();
      const { courses } = await resolveCourses(h, a.course, a.semester);
      const hit = (await fetchContent(h, courses, ContentType.NOTIFICATION)).find(({ item }) => item.id === a.id);
      if (!hit) throw new Error(`没找到公告 ${a.id}`);
      const { course, item } = hit;
      return {
        course: courseRef(course),
        id: item.id,
        title: item.title,
        publisher: item.publisher,
        published: fmtTime(item.publishTime),
        expires: item.expireTime ? fmtTime(item.expireTime) : undefined,
        attachment: item.attachment ? { id: item.attachment.id, name: item.attachment.name, size: item.attachment.size } : undefined,
        text: htmlToText(item.content),
      };
    }),
  );

  server.registerTool(
    'download',
    {
      title: '下载到本机',
      description:
        '把课程文件、作业附件或公告附件下载到本机下载目录（增量：已下载且未更新的跳过，不会覆盖用户改过的文件）。' +
        '返回每个文件的本地路径。不确定数量时先用 dry_run 预览；不带任何筛选条件会下载整个学期',
      inputSchema: {
        type: z.enum(['files', 'homework', 'notices', 'all']).optional().describe('下载内容：课程文件、作业附件、公告附件或全部，默认 files'),
        course: courseArg,
        semester: semesterArg,
        ids: z.array(z.string()).optional().describe('只下载这些文件 ID 或附件 ID'),
        new_only: z.boolean().optional().describe('只下新的：未读文件、未交作业的附件、未读公告的附件'),
        search: z.string().optional().describe('按文件名、分类、作业或公告标题筛选'),
        dry_run: z.boolean().optional().describe('只预览将下载哪些文件，不实际下载'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    wrap(async (a: { type?: string; course?: string; semester?: string; ids?: string[]; new_only?: boolean; search?: string; dry_run?: boolean }) => {
      const r = await runDownload(
        await helper(),
        { type: a.type, course: a.course, semester: a.semester, ids: a.ids, newOnly: a.new_only, search: a.search, dryRun: a.dry_run },
        (line) => process.stderr.write(line + '\n'),
      );
      const shown = r.entries.filter((e) => e.status !== 'up-to-date').concat(r.entries.filter((e) => e.status === 'up-to-date'));
      return { ...r, entries: shown.slice(0, 200), entriesOmitted: Math.max(0, shown.length - 200) || undefined };
    }),
  );

  server.registerTool(
    'read_document',
    {
      title: '读取已下载文档的文本',
      description:
        '提取下载目录中文档的文本，供阅读、总结、答疑。支持 PDF（按页）、pptx（按幻灯片）、docx、ipynb 和纯文本类文件；扫描版 PDF 没有文字层，读不出来。' +
        '用 id 时若文件还没下载，会先自动下载（课程文件或附件均可）。长文档请用 pages 分段读',
      inputSchema: {
        id: z.string().optional().describe('文件 ID 或附件 ID'),
        path: z.string().optional().describe('文件路径：绝对路径，或相对下载根目录的路径；必须位于下载目录内'),
        course: courseArg,
        pages: z.string().optional().describe('PDF 页码或 pptx 幻灯片编号，如 "1-5" 或 "1,3,8-10"；省略为全部'),
        max_chars: z.number().int().positive().optional().describe('最多返回多少字符，默认 30000'),
      },
      annotations: RO,
    },
    wrap(async (a: { id?: string; path?: string; course?: string; pages?: string; max_chars?: number }) => {
      const root = resolve(defaultDownloadDir());
      let abs: string;
      if (a.path) {
        abs = resolve(isAbsolute(a.path) ? a.path : join(root, a.path));
      } else if (a.id) {
        const manifest = await loadManifest(root);
        const key = Object.keys(manifest).find((k) => k === a.id || k.endsWith(':' + a.id));
        if (key) {
          abs = resolve(root, manifest[key].path);
        } else {
          const r = await runDownload(await helper(), { ids: [a.id], type: 'all', course: a.course }, (l) => process.stderr.write(l + '\n'));
          const e = r.entries.find((x) => x.id === a.id && (x.status === 'downloaded' || x.status === 'up-to-date'));
          if (!e) throw new Error(`文件 ${a.id} 下载失败：${r.entries.find((x) => x.id === a.id)?.error ?? '未知原因'}`);
          abs = resolve(e.path);
        }
      } else {
        throw new Error('需要提供 id 或 path');
      }
      // 只允许读下载目录里的文件，防止被用来读本机其他文件
      const rel = relative(root, abs);
      if (rel.startsWith('..') || isAbsolute(rel)) throw new Error(`只能读取下载目录（${root}）里的文件`);
      return readDocument(abs, a.pages, a.max_chars ?? 30000);
    }),
  );

  await server.connect(new StdioServerTransport());
  process.stderr.write('thu-learn MCP 服务已启动（stdio）\n');
}

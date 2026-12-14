// 查询命令：files / homework / notices。
// 三条命令的共同模式：先按 [课程] 参数选出课程（省略则为本学期全部课程），
// 再用 getAllContents 并发拉取内容，最后排序、过滤、输出表格或 JSON。
import type { Command } from 'commander';
import { ContentType, CourseType, type CourseInfo, type Learn2018Helper } from 'thu-learn-lib';
import { CliError, getHelper } from './client.js';
import { courseName, resolveCourses } from './courses.js';
import { fmtRemaining, fmtTime, htmlToText, truncate } from './format.js';
import { printTable } from './table.js';

interface CommonOpts {
  semester?: string;
  json?: boolean;
  limit?: string;
  search?: string;
}

/** 拉取若干课程的某类内容，并给每一条附上所属课程 */
export async function fetchContent<T extends ContentType>(
  helper: Learn2018Helper,
  courses: CourseInfo[],
  type: T,
) {
  const byId = new Map(courses.map((c) => [c.id, c]));
  // allowFailure=true：个别课程拉取失败时跳过它，不影响其他课程
  const content = await helper.getAllContents(
    courses.map((c) => c.id),
    type,
    CourseType.STUDENT,
    true,
  );
  return Object.entries(content).flatMap(([courseId, items]) =>
    (items ?? []).map((item) => ({ course: byId.get(courseId)!, item })),
  );
}

function applyLimit<T>(rows: T[], limit?: string): T[] {
  if (!limit) return rows;
  const n = Number(limit);
  if (!Number.isInteger(n) || n <= 0) throw new CliError(`--limit 需要正整数，收到“${limit}”`);
  return rows.slice(0, n);
}

const kw = (s?: string) => s?.trim().toLowerCase();
const courseRef = (c: CourseInfo) => ({ id: c.id, number: c.courseNumber, name: courseName(c) });

export function registerQueryCommands(program: Command): void {
  // ---------------- 课程文件 ----------------
  program
    .command('files')
    .description('列出课程文件（默认本学期全部课程，按上传时间从新到旧）')
    .argument('[课程]', '课程 ID、课程号或课程名（支持“抽代”这类缩写）')
    .option('-s, --semester <学期>', '学期，例如 2025-2026-1')
    .option('--new', '只看未读的新文件')
    .option('-k, --search <关键词>', '按文件名、说明或分类筛选')
    .option('-n, --limit <条数>', '最多显示多少条')
    .option('--json', '输出 JSON')
    .action(async (query: string | undefined, opts: CommonOpts & { new?: boolean }) => {
      const helper = await getHelper();
      const { semester, courses } = await resolveCourses(helper, query, opts.semester);
      let rows = await fetchContent(helper, courses, ContentType.FILE);
      const k = kw(opts.search);
      rows = rows
        .filter(({ item }) => !opts.new || item.isNew)
        .filter(
          ({ item }) =>
            !k ||
            [item.title, item.description, item.category?.title].some((s) => s?.toLowerCase().includes(k)),
        )
        .sort((a, b) => b.item.uploadTime.getTime() - a.item.uploadTime.getTime());
      rows = applyLimit(rows, opts.limit);

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              semester,
              files: rows.map(({ course, item }) => ({
                course: courseRef(course),
                id: item.id,
                fileId: item.fileId,
                title: item.title,
                description: item.description,
                category: item.category?.title,
                fileType: item.fileType,
                size: item.rawSize,
                uploadTime: item.uploadTime,
                isNew: item.isNew,
                markedImportant: item.markedImportant,
                downloadUrl: item.downloadUrl,
              })),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`学期 ${semester}，${courses.length} 门课程，共 ${rows.length} 个文件`);
      printTable(
        ['课程', '分类', '文件名', '类型', '大小', '上传时间', '', '文件 ID（下载用）'],
        rows.map(({ course, item }) => [
          truncate(courseName(course), 16),
          truncate(item.category?.title ?? '', 12),
          truncate(item.title, 36),
          item.fileType,
          item.size,
          fmtTime(item.uploadTime),
          [item.isNew ? '新' : '', item.markedImportant ? '重要' : ''].filter(Boolean).join(' '),
          item.id,
        ]),
      );
    });

  // ---------------- 课程作业 ----------------
  program
    .command('homework')
    .alias('hw')
    .description('列出课程作业（未交的排在前面，按截止时间排序）')
    .argument('[课程]', '课程 ID、课程号或课程名')
    .option('-s, --semester <学期>', '学期，例如 2025-2026-1')
    .option('-p, --pending', '只看还没交、且还能交的作业')
    .option('--show <作业ID>', '显示某个作业的说明、附件和批改意见')
    .option('-n, --limit <条数>', '最多显示多少条')
    .option('--json', '输出 JSON')
    .action(async (query: string | undefined, opts: CommonOpts & { pending?: boolean; show?: string }) => {
      const helper = await getHelper();
      const { semester, courses } = await resolveCourses(helper, query, opts.semester);
      const now = Date.now();
      let rows = await fetchContent(helper, courses, ContentType.HOMEWORK);

      if (opts.show) {
        const hit = rows.find(({ item }) => item.id === opts.show);
        if (!hit) throw new CliError(`没找到作业 ${opts.show}（可以先不带 --show 列出作业 ID）`);
        const { course, item } = hit;
        if (opts.json) {
          console.log(JSON.stringify({ course: courseRef(course), ...item }, null, 2));
          return;
        }
        const lines = [
          `${courseName(course)} · ${item.title}`,
          `截止：${fmtTime(item.deadline)}（${fmtRemaining(item.deadline)}）` +
            (item.lateSubmissionDeadline ? `，补交截止：${fmtTime(item.lateSubmissionDeadline)}` : ''),
          `状态：${status(item)}` + (item.submitTime ? `，提交于 ${fmtTime(item.submitTime)}` : ''),
          item.attachment ? `附件：${item.attachment.name}（${item.attachment.size}）` : '',
          '',
          htmlToText(item.description) || '（无作业说明）',
        ];
        if (item.graded) {
          lines.push('', `—— 批改（${item.graderName ?? ''} ${fmtTime(item.gradeTime)}）——`);
          lines.push(htmlToText(item.gradeContent) || '（无评语）');
        }
        if (item.answerContent || item.answerAttachment) {
          lines.push('', '—— 参考答案 ——', htmlToText(item.answerContent));
          if (item.answerAttachment) lines.push(`答案附件：${item.answerAttachment.name}`);
        }
        console.log(lines.filter((l, i) => l !== '' || i > 0).join('\n'));
        return;
      }

      const open = (h: (typeof rows)[number]['item']) =>
        !h.submitted && Math.max(h.deadline.getTime(), h.lateSubmissionDeadline?.getTime() ?? 0) > now;
      rows = rows
        .filter(({ item }) => !opts.pending || open(item))
        .sort((a, b) => {
          const pa = open(a.item) ? 0 : 1;
          const pb = open(b.item) ? 0 : 1;
          if (pa !== pb) return pa - pb;
          // 未完成的按截止时间从近到远；其余按截止时间从新到旧
          return pa === 0
            ? a.item.deadline.getTime() - b.item.deadline.getTime()
            : b.item.deadline.getTime() - a.item.deadline.getTime();
        });
      rows = applyLimit(rows, opts.limit);

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              semester,
              homework: rows.map(({ course, item }) => ({
                course: courseRef(course),
                id: item.id,
                title: item.title,
                deadline: item.deadline,
                lateSubmissionDeadline: item.lateSubmissionDeadline,
                submitted: item.submitted,
                submitTime: item.submitTime,
                graded: item.graded,
                grade: item.grade ?? item.gradeLevel,
                status: status(item),
              })),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`学期 ${semester}，${courses.length} 门课程，共 ${rows.length} 个作业`);
      printTable(
        ['课程', '作业', '截止时间', '剩余', '状态', '作业 ID'],
        rows.map(({ course, item }) => [
          truncate(courseName(course), 16),
          truncate(item.title, 30),
          fmtTime(item.deadline),
          item.submitted ? '' : fmtRemaining(item.deadline),
          status(item),
          item.id,
        ]),
      );
    });

  // ---------------- 课程公告 ----------------
  program
    .command('notices')
    .alias('notice')
    .description('列出课程公告（按发布时间从新到旧）')
    .argument('[课程]', '课程 ID、课程号或课程名')
    .option('-s, --semester <学期>', '学期，例如 2025-2026-1')
    .option('-u, --unread', '只看未读公告')
    .option('-k, --search <关键词>', '按标题或正文筛选')
    .option('--show <公告ID>', '显示某条公告的全文')
    .option('-n, --limit <条数>', '最多显示多少条')
    .option('--json', '输出 JSON（含正文纯文本）')
    .action(async (query: string | undefined, opts: CommonOpts & { unread?: boolean; show?: string }) => {
      const helper = await getHelper();
      const { semester, courses } = await resolveCourses(helper, query, opts.semester);
      let rows = await fetchContent(helper, courses, ContentType.NOTIFICATION);

      if (opts.show) {
        const hit = rows.find(({ item }) => item.id === opts.show);
        if (!hit) throw new CliError(`没找到公告 ${opts.show}（可以先不带 --show 列出公告 ID）`);
        const { course, item } = hit;
        if (opts.json) {
          console.log(JSON.stringify({ course: courseRef(course), ...item, text: htmlToText(item.content) }, null, 2));
          return;
        }
        console.log(`${courseName(course)} · ${item.title}`);
        console.log(`${item.publisher}  ${fmtTime(item.publishTime)}`);
        if (item.attachment) console.log(`附件：${item.attachment.name}（${item.attachment.size}）`);
        console.log('\n' + (htmlToText(item.content) || '（无正文）'));
        return;
      }

      const k = kw(opts.search);
      rows = rows
        .filter(({ item }) => !opts.unread || !item.hasRead)
        .filter(({ item }) => !k || item.title.toLowerCase().includes(k) || htmlToText(item.content).toLowerCase().includes(k))
        .sort((a, b) => b.item.publishTime.getTime() - a.item.publishTime.getTime());
      rows = applyLimit(rows, opts.limit);

      if (opts.json) {
        console.log(
          JSON.stringify(
            {
              semester,
              notices: rows.map(({ course, item }) => ({
                course: courseRef(course),
                id: item.id,
                title: item.title,
                publisher: item.publisher,
                publishTime: item.publishTime,
                hasRead: item.hasRead,
                markedImportant: item.markedImportant,
                attachment: item.attachment?.name,
                text: htmlToText(item.content),
              })),
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`学期 ${semester}，${courses.length} 门课程，共 ${rows.length} 条公告`);
      printTable(
        ['课程', '标题', '发布人', '发布时间', '', '公告 ID'],
        rows.map(({ course, item }) => [
          truncate(courseName(course), 16),
          truncate(item.title, 36),
          item.publisher,
          fmtTime(item.publishTime),
          [item.hasRead ? '' : '未读', item.markedImportant ? '重要' : '', item.attachment ? '附件' : '']
            .filter(Boolean)
            .join(' '),
          item.id,
        ]),
      );
    });
}

function status(h: {
  submitted: boolean;
  graded: boolean;
  grade?: number;
  gradeLevel?: string;
  isLateSubmission: boolean;
  deadline: Date;
  lateSubmissionDeadline?: Date;
}): string {
  if (h.graded) {
    const g = h.grade ?? h.gradeLevel;
    return g !== undefined && g !== '' ? `已批改 ${g}` : '已批改';
  }
  if (h.submitted) return h.isLateSubmission ? '已补交' : '已提交';
  const now = Date.now();
  if (h.deadline.getTime() > now) return '未提交';
  if (h.lateSubmissionDeadline && h.lateSubmissionDeadline.getTime() > now) return '可补交';
  return '未交（已截止）';
}

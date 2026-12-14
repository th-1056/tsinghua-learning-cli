// 课程选择：用户可以输入课程 ID、课程号、课程名的一部分，或者按顺序出现的几个字（“抽代”→“抽象代数”）。
import type { CourseInfo, Learn2018Helper } from 'thu-learn-lib';
import { CliError } from './client.js';

/** query 的每个字符按顺序出现在 name 里，例如“数分”匹配“数学分析(3)” */
function isSubsequence(query: string, name: string): boolean {
  let i = 0;
  for (const ch of name) if (ch === query[i]) i++;
  return i === query.length;
}

export function matchCourses(courses: CourseInfo[], query: string): CourseInfo[] {
  const q = query.trim().toLowerCase();
  // 精确匹配优先：课程 ID 或课程号
  const exact = courses.filter((c) => c.id === query || c.courseNumber === query);
  if (exact.length) return exact;
  const names = (c: CourseInfo) => [c.chineseName, c.englishName, c.name].map((n) => (n ?? '').toLowerCase());
  const sub = courses.filter((c) => names(c).some((n) => n.includes(q)));
  if (sub.length) return sub;
  return courses.filter((c) => names(c).some((n) => isSubsequence(q, n)));
}

export interface ResolvedCourses {
  semester: string;
  courses: CourseInfo[];
}

/** 不给 query 时返回该学期全部课程；给了但一门都没匹配上时报错并列出可选课程 */
export async function resolveCourses(
  helper: Learn2018Helper,
  query?: string,
  semester?: string,
): Promise<ResolvedCourses> {
  const sem = semester ?? (await helper.getCurrentSemester()).id;
  const all = await helper.getCourseList(sem);
  if (!query) return { semester: sem, courses: all };
  const matched = matchCourses(all, query);
  if (!matched.length) {
    const list = all.map((c) => `  ${c.courseNumber}  ${c.chineseName || c.name}`).join('\n');
    throw new CliError(`学期 ${sem} 里没有匹配“${query}”的课程。可选课程：\n${list}`);
  }
  return { semester: sem, courses: matched };
}

export const courseName = (c: CourseInfo) => c.chineseName || c.name;

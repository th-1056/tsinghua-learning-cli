#!/usr/bin/env node
// thu：清华网络学堂命令行工具入口
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';
import { Command } from 'commander';
import { confirm, input, password, select } from '@inquirer/prompts';
import { FailReason } from 'thu-learn-lib';
import { deleteCredential, loadCredential, saveCredential, type StoredCredential } from './credentials.js';
import { CliError, explain, getHelper, isFail } from './client.js';
import { enrollDevice, type TwoFactorMethod } from './enroll.js';
import { printTable } from './table.js';
import { registerQueryCommands } from './query.js';
import { registerDownloadCommand } from './download.js';

const program = new Command();
program.name('thu').description('清华网络学堂命令行工具').version('0.1.0');

program
  .command('login')
  .description('登录并把本机登记为统一认证的受信任设备（只需做一次）')
  .option('-u, --username <学号>', '学号')
  .option('--fingerprint <指纹>', '使用已受信任的设备指纹（例如从浏览器取得），跳过二次认证')
  .action(async (opts: { username?: string; fingerprint?: string }) => {
    const existing = loadCredential();
    const username = opts.username ?? (await input({ message: '学号', default: existing?.username }));
    const pwd = await password({ message: '统一认证密码', mask: '*' });
    // 同一学号沿用已存的指纹，避免每次登录都在受信任设备列表里新增一台
    const fingerPrint =
      opts.fingerprint ??
      (existing?.username === username ? existing.fingerPrint : randomBytes(16).toString('hex'));
    const cred: StoredCredential = { username, password: pwd, fingerPrint };

    let helper;
    try {
      helper = await getHelper(cred);
    } catch (e) {
      if (!isFail(e, FailReason.DOUBLE_AUTH)) throw e;
      console.log('需要二次认证。接下来把本机登记为受信任设备，之后登录就不再需要验证码。');
      const result = await enrollDevice(username, pwd, fingerPrint, {
        deviceName: `thu-learn-cli@${hostname()}`,
        chooseMethod: async ({ hasWeChat, phone, hasTotp }) => {
          const choices: { name: string; value: TwoFactorMethod }[] = [];
          if (hasWeChat) choices.push({ name: '微信', value: 'wechat' });
          if (phone) choices.push({ name: `短信（${phone}）`, value: 'mobile' });
          if (hasTotp) choices.push({ name: 'TOTP 验证器 App', value: 'totp' });
          if (choices.length === 0) throw new CliError('账号没有可用的二次认证方式。');
          return select({ message: '选择二次认证方式', choices });
        },
        askCode: (method) =>
          input({ message: method === 'totp' ? '验证器 App 上的 6 位动态码' : '收到的验证码' }),
      });
      if (result === 'trusted') console.log('本机已登记为受信任设备。');
      helper = await getHelper(cred);
    }

    saveCredential(cred);
    const info = await helper.getUserInfo();
    console.log(`登录成功：${info.name}（${info.department}）。凭据已存入系统凭据库。`);
  });

program
  .command('logout')
  .description('删除本机保存的凭据')
  .action(async () => {
    if (!loadCredential()) {
      console.log('本机没有保存凭据。');
      return;
    }
    if (await confirm({ message: '确定删除本机保存的学号、密码和设备指纹？', default: false })) {
      deleteCredential();
      console.log('已删除。统一认证那边的受信任设备记录仍在，可到 id.tsinghua.edu.cn 账号设置里移除。');
    }
  });

program
  .command('whoami')
  .description('显示当前登录的用户')
  .action(async () => {
    const info = await (await getHelper()).getUserInfo();
    console.log(`${info.name}（${info.department}）`);
  });

program
  .command('semesters')
  .description('列出所有学期')
  .option('--json', '输出 JSON')
  .action(async (opts: { json?: boolean }) => {
    const helper = await getHelper();
    const [ids, current] = await Promise.all([helper.getSemesterIdList(), helper.getCurrentSemester()]);
    if (opts.json) {
      console.log(JSON.stringify({ current: current.id, semesters: ids }, null, 2));
      return;
    }
    for (const id of ids) console.log(id === current.id ? `${id}  ← 当前学期` : id);
  });

program
  .command('courses')
  .description('列出某学期的课程（默认当前学期）')
  .option('-s, --semester <学期>', '学期，例如 2025-2026-1')
  .option('--json', '输出 JSON')
  .action(async (opts: { semester?: string; json?: boolean }) => {
    const helper = await getHelper();
    const semester = opts.semester ?? (await helper.getCurrentSemester()).id;
    const courses = await helper.getCourseList(semester);
    if (opts.json) {
      console.log(JSON.stringify({ semester, courses }, null, 2));
      return;
    }
    console.log(`学期 ${semester}，共 ${courses.length} 门课程`);
    printTable(
      ['课程号', '课程名', '教师', '课程 ID'],
      courses.map((c) => [c.courseNumber, c.chineseName || c.name, c.teacherName, c.id]),
    );
  });

registerQueryCommands(program);
registerDownloadCommand(program);

program
  .command('mcp')
  .description('以 MCP 服务方式运行（stdio），供 Claude Code 等 AI agent 调用')
  .action(async () => {
    // 按需加载：MCP SDK 和 PDF 解析库较大，普通命令不必加载
    const { startMcpServer } = await import('./mcp.js');
    await startMcpServer();
  });

program.parseAsync().catch((e: unknown) => {
  // 用户按 Ctrl+C 退出交互提示时，inquirer 抛 ExitPromptError，安静退出即可
  if (e instanceof Error && e.name === 'ExitPromptError') process.exit(130);
  console.error(`错误：${explain(e)}`);
  process.exit(1);
});

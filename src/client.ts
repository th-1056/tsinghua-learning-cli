// 把 thu-learn-lib 包一层：从凭据库读凭据、登录、把库的英文错误翻译成可操作的中文提示。
import { ApiError, FailReason, Learn2018Helper } from 'thu-learn-lib';
import { loadCredential, type StoredCredential } from './credentials.js';

export class CliError extends Error {}

export function isFail(e: unknown, reason: FailReason): boolean {
  return e instanceof ApiError && e.reason === reason;
}

export function explain(e: unknown): string {
  if (e instanceof CliError) return e.message;
  if (e instanceof ApiError) {
    switch (e.reason) {
      case FailReason.DOUBLE_AUTH:
        return '统一认证要求二次认证：设备指纹未受信任或已失效。请在终端运行 thu login 重新认证。';
      case FailReason.CAPTCHA_REQUIRED:
        return '统一认证要求图形验证码。请先在浏览器里登录一次 id.tsinghua.edu.cn，稍后再试。';
      case FailReason.BAD_CREDENTIAL:
        return '学号或密码错误。请运行 thu login 重新登录。';
      case FailReason.NO_CREDENTIAL:
        return '还没有保存凭据，请先运行 thu login。';
      default:
        return `网络学堂接口出错：${e.reason}`;
    }
  }
  return e instanceof Error ? e.message : String(e);
}

/** 用给定凭据（默认读凭据库）登录并返回 helper；session 过期时库会用 provider 自动重登 */
export async function getHelper(credential?: StoredCredential): Promise<Learn2018Helper> {
  const c = credential ?? loadCredential();
  if (!c) throw new CliError('还没有保存凭据，请先运行 thu login。');
  const helper = new Learn2018Helper({ provider: () => c });
  await helper.login();
  return helper;
}

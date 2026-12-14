// 凭据存储：学号、密码、设备指纹整体存进系统凭据库
// （Windows 是“凭据管理器”，macOS 是钥匙串，Linux 是 Secret Service），
// 不落到任何明文文件里。MCP 服务也从这里读，agent 看不到这些值。
import { Entry } from '@napi-rs/keyring';

const SERVICE = 'thu-learn-cli';
const ACCOUNT = 'default';

export interface StoredCredential {
  username: string;
  password: string;
  /** 统一认证登记为“受信任设备”的指纹；完成一次二次认证后，带上它登录不再触发二次认证 */
  fingerPrint: string;
}

const entry = () => new Entry(SERVICE, ACCOUNT);

export function loadCredential(): StoredCredential | null {
  const raw = entry().getPassword();
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as StoredCredential;
    return c.username && c.password && c.fingerPrint ? c : null;
  } catch {
    return null;
  }
}

export function saveCredential(c: StoredCredential): void {
  entry().setPassword(JSON.stringify(c));
}

/** 返回 true 表示确实删掉了一条已存的凭据 */
export function deleteCredential(): boolean {
  return entry().deletePassword();
}

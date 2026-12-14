// 把本机生成的设备指纹登记为统一认证的“受信任设备”。
//
// 背景：thu-learn-lib 登录时遇到二次认证会直接抛 DOUBLE_AUTH，不负责处理。
// 统一认证的规则是：某个 fingerPrint 完成过一次二次认证并被保存为受信任设备后，
// 之后用“学号 + 密码 + 这个 fingerPrint”登录就不再要求二次认证。
// 所以 `thu login` 只需要人工走一次下面的流程，之后 CLI 和 MCP 都能静默登录。
//
// 接口参考 thu-info-lib（thu-info-community/thu-info-app，packages/thu-info-lib/src/lib/core.ts）。
import * as cheerio from 'cheerio';
import { sm2 } from 'sm-crypto';
import { CookieSession } from './http.js';

const ID = 'https://id.tsinghua.edu.cn';
// 网络学堂专用的统一认证登录页（与 thu-learn-lib 相同）
const ID_LOGIN = `${ID}/do/off/ui/auth/login/form/bb5df85216504820be7bba2b0ae1535b/0`;
const ID_LOGIN_CHECK = `${ID}/do/off/ui/auth/login/check`;
const DOUBLE_AUTH = `${ID}/b/doubleAuth/login`;
const SAVE_FINGER = `${ID}/b/doubleAuth/personal/saveFinger`;

export type TwoFactorMethod = 'wechat' | 'mobile' | 'totp';

export interface EnrollHooks {
  chooseMethod(options: { hasWeChat: boolean; phone: string | null; hasTotp: boolean }): Promise<TwoFactorMethod>;
  askCode(method: TwoFactorMethod): Promise<string>;
  /** 在统一认证“受信任设备”列表里显示的名字 */
  deviceName: string;
}

export class EnrollError extends Error {}

interface DoubleAuthReply {
  result: string;
  msg: string;
  object?: any;
}

async function doubleAuth(s: CookieSession, form: Record<string, string>): Promise<DoubleAuthReply> {
  const res = await s.fetch(DOUBLE_AUTH, { form });
  const text = await res.text();
  try {
    return JSON.parse(text) as DoubleAuthReply;
  } catch {
    throw new EnrollError(`二次认证接口返回了非 JSON 内容（HTTP ${res.status}）`);
  }
}

/**
 * 返回 'trusted'：刚完成二次认证并登记了指纹；
 * 返回 'no-2fa'：这次登录没有要求二次认证（指纹已受信任，或账号未开启二次认证）。
 */
export async function enrollDevice(
  username: string,
  password: string,
  fingerPrint: string,
  hooks: EnrollHooks,
): Promise<'trusted' | 'no-2fa'> {
  const s = new CookieSession();

  // 1. 打开登录页，拿 SM2 公钥（密码要用它加密后提交）
  const loginHtml = await (await s.fetch(ID_LOGIN)).text();
  if (loginHtml.includes(`$("#c_code").removeClass('hidden');`)) {
    throw new EnrollError('统一认证要求图形验证码。请先在浏览器里登录一次 id.tsinghua.edu.cn，稍后再试。');
  }
  const publicKey = cheerio.load(loginHtml)('#sm2publicKey').text().trim();
  if (!publicKey) throw new EnrollError('登录页里没找到 SM2 公钥，统一认证页面可能改版了。');

  // 2. 提交学号、加密后的密码和指纹
  const checkRes = await s.fetch(ID_LOGIN_CHECK, {
    form: {
      i_user: username,
      i_pass: '04' + sm2.doEncrypt(password, publicKey),
      singleLogin: 'on',
      fingerPrint,
      fingerGenPrint: '',
      fingerGenPrint3: '',
      i_captcha: '',
    },
  });
  const checkHtml = await checkRes.text();
  if (!checkHtml.includes('二次认证')) {
    if (checkHtml.includes('登录成功')) return 'no-2fa';
    const note = cheerio.load(checkHtml)('#msg_note').text().trim();
    throw new EnrollError(note || '登录失败：学号或密码可能有误。');
  }

  // 3. 查询可用的二次认证方式，让用户选
  const approaches = await doubleAuth(s, { action: 'FIND_APPROACHES' });
  if (approaches.result !== 'success') throw new EnrollError(`查询二次认证方式失败：${approaches.msg}`);
  const o = approaches.object ?? {};
  const method = await hooks.chooseMethod({
    hasWeChat: Boolean(o.hasWeChatBool),
    phone: o.phone ?? null,
    hasTotp: Boolean(o.hasTotp),
  });

  // 4. 发送验证码（TOTP 由验证器 App 生成，这一步对它只是告知服务端所选方式）
  const sent = await doubleAuth(s, { action: 'SEND_CODE', type: method });
  if (sent.result !== 'success') throw new EnrollError(`发送验证码失败：${sent.msg}`);

  // 5. 校验验证码
  const code = (await hooks.askCode(method)).trim();
  const verified = await doubleAuth(s, {
    action: method === 'totp' ? 'VERITY_TOTP_CODE' : 'VERITY_CODE',
    vericode: code,
  });
  if (verified.result !== 'success') throw new EnrollError(`验证码校验失败：${verified.msg}`);

  // 6. 把指纹保存为受信任设备
  const saved = await (await s.fetch(SAVE_FINGER, {
    form: { fingerprint: fingerPrint, deviceName: hooks.deviceName, radioVal: '是' },
  })).text();
  let savedReply: DoubleAuthReply;
  try {
    savedReply = JSON.parse(saved);
  } catch {
    throw new EnrollError('保存受信任设备时返回了非 JSON 内容。');
  }
  if (savedReply.result !== 'success') {
    if (/上限|limit/i.test(savedReply.msg)) {
      throw new EnrollError(
        '受信任设备数量已达上限。请到 id.tsinghua.edu.cn 的账号设置里删掉不用的设备，再运行 thu login。',
      );
    }
    throw new EnrollError(`保存受信任设备失败：${savedReply.msg}`);
  }

  // 7. 走完这次登录的重定向，让服务端把流程收尾
  // 正文要读掉，否则连接不释放，进程会多挂 10 秒左右（见 http.ts）
  if (verified.object?.redirectUrl) await (await s.fetch(ID + verified.object.redirectUrl)).text();
  return 'trusted';
}

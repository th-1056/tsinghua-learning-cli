// 带 cookie 的最小 HTTP 会话，只给“登记受信任设备”流程用。
// Node 自带的 fetch 不管理 cookie，而统一认证的多步交互（登录 → 二次认证 → 保存指纹）
// 依赖同一个服务端会话，所以这里手动处理 Set-Cookie 和重定向。

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) thu-learn-cli/0.1';

export class CookieSession {
  /** host -> (cookie 名 -> 值)；只按域名后缀匹配，忽略 path，对统一认证足够 */
  private jar = new Map<string, Map<string, string>>();

  private cookieHeader(url: URL): string {
    const pairs: string[] = [];
    for (const [domain, cookies] of this.jar) {
      if (url.hostname === domain || url.hostname.endsWith('.' + domain)) {
        for (const [k, v] of cookies) pairs.push(`${k}=${v}`);
      }
    }
    return pairs.join('; ');
  }

  private store(url: URL, res: Response): void {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attrs] = line.split(';');
      const eq = pair.indexOf('=');
      if (eq < 0) continue;
      const name = pair.slice(0, eq).trim();
      const value = pair.slice(eq + 1).trim();
      const domainAttr = attrs.map((a) => a.trim()).find((a) => /^domain=/i.test(a));
      const domain = domainAttr ? domainAttr.slice(7).replace(/^\./, '') : url.hostname;
      if (!this.jar.has(domain)) this.jar.set(domain, new Map());
      this.jar.get(domain)!.set(name, value);
    }
  }

  /** 发请求并手动跟随重定向（最多 10 次），每一跳都收发 cookie */
  async fetch(input: string, init: { method?: string; form?: Record<string, string> } = {}): Promise<Response> {
    let url = new URL(input);
    let method = init.method ?? (init.form ? 'POST' : 'GET');
    let body: URLSearchParams | undefined = init.form ? new URLSearchParams(init.form) : undefined;
    for (let hop = 0; hop < 10; hop++) {
      const headers: Record<string, string> = { 'User-Agent': UA };
      const cookie = this.cookieHeader(url);
      if (cookie) headers.Cookie = cookie;
      const res = await fetch(url, { method, body, headers, redirect: 'manual' });
      this.store(url, res);
      const location = res.headers.get('location');
      if (res.status >= 300 && res.status < 400 && location) {
        // 重定向响应的正文用不上，但必须丢弃：没读完的正文会一直占着连接，
        // 进程要等服务器的 keep-alive 超时（统一认证是 10 秒）才能退出
        await res.body?.cancel();
        url = new URL(location, url);
        // 301/302/303 按浏览器惯例改成 GET 并丢弃请求体
        if (res.status !== 307 && res.status !== 308) {
          method = 'GET';
          body = undefined;
        }
        continue;
      }
      return res;
    }
    throw new Error(`重定向次数过多：${input}`);
  }
}

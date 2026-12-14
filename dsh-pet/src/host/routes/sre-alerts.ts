/**
 * 报警收件箱路由：GET /sre-alerts 读看板快照，POST /sre-alerts/review 标记或取消审计。
 *
 * 只读收件箱；唯一的写是审计标记（`{"file": "<报警文件名>", "reviewed": true|false}`）。
 * POST 不在公开只读白名单里，必须带令牌（只有面板页拿得到，见 src/app/desktop-auth.ts）。
 * @module dsh-pet/src/host/routes/sre-alerts
 */
import { alertFile } from '../sre-alerts.ts';
import { failResult, internalError, invalidJson, methodNotAllowed, okResult, payloadTooLarge } from './result.ts';
import type { RouteHandler } from './types.ts';

export const handleSreAlertsRoutes: RouteHandler = async (deps, { rest, method, body }) => {
  if (rest !== 'sre-alerts' && rest !== 'sre-alerts/review') return undefined;
  if (!deps.sreAlerts) return failResult('unsupported', '当前宿主未启用报警收件箱');
  if (rest === 'sre-alerts') {
    if (method !== 'GET') return methodNotAllowed();
    try {
      return okResult(await deps.sreAlerts.snapshot());
    } catch {
      return internalError();
    }
  }
  if (method !== 'POST') return methodNotAllowed();
  if (Buffer.byteLength(body ?? '', 'utf8') > 512) return payloadTooLarge();
  let raw: unknown;
  try {
    raw = JSON.parse(body ?? '');
  } catch {
    return invalidJson();
  }
  const r = raw as { file?: unknown; reviewed?: unknown } | null;
  if (
    !r ||
    typeof r !== 'object' ||
    Array.isArray(r) ||
    Object.keys(r).length !== 2 ||
    !alertFile.safeParse(r.file).success ||
    typeof r.reviewed !== 'boolean'
  )
    return failResult('bad-request', '无效的审计请求');
  try {
    if (!(await deps.sreAlerts.review(r.file as string, r.reviewed)))
      return failResult('bad-request', '报警不在看板里');
    return okResult({ ok: true });
  } catch {
    return internalError();
  }
};

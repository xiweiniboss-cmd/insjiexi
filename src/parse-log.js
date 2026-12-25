// Opt in separately from the abuse guard. Use only a normalized public permalink
// and a status code, never the submitted body, query parameters or file tokens.
export function logParse(request, env, ctx, permalink, status) {
  if (env.INS_PARSE_LOG !== '1' || /^(1|true|yes|on)$/i.test(env.PARSE_LOG_OFF || '') ||
      !env.PARSE_DB?.prepare) return;
  try {
    const job = env.PARSE_DB.prepare(
      "INSERT INTO parse_log(ts,site,url,ok,status,reason,ip) VALUES(?,'ins',?,?,?,?,?)"
    ).bind(Date.now(),permalink,+(status===200),status,status===200?'':'HTTP '+status,
      request.headers.get('CF-Connecting-IP')).run().catch(() => {});
    ctx?.waitUntil?.(job);
  } catch { /* Logging is optional and must not change settlement. */ }
}

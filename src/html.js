// Server-rendered pages. No scripts; every interpolated value is escaped.

export const escapeHtml = (value) =>
  String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const STYLE = `
:root{color-scheme:light dark}*{box-sizing:border-box}
body{margin:0;padding:1rem;font:16px/1.5 system-ui,sans-serif}
main{max-width:30rem;margin:2rem auto}
label{display:block;margin:1rem 0 .25rem;font-weight:600}
input,select,button{width:100%;padding:.6rem;font:inherit}
input[type=checkbox]{width:auto}
button{margin-top:1.2rem;font-weight:600}
code{display:block;padding:.6rem;border:1px solid;border-radius:6px;word-break:break-all;user-select:all}
.note{font-size:.9rem;opacity:.8}`;

/** formAction lists where a form may post to, including the redirect that follows. */
export function page(title, body, { status = 200, formAction = "'self'" } = {}) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title>
<style>${STYLE}</style></head><body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}; base-uri 'none'; frame-ancestors 'none'`,
      "x-frame-options": "DENY",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
    },
  });
}

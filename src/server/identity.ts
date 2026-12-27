/**
 * Mengenali server lain milik akun Vercel yang sama lewat token OIDC, sehingga tidak ada kunci yang perlu dibuat atau disimpan.
 * https://vercel.com/docs/oidc
 *
 * Pengirim diterima kalau tokennya ditandatangani Vercel, berasal dari deployment produksi, dan pemiliknya sama dengan
 * pemilik Telusur ini. Pemilik itu dibaca dari token Telusur sendiri, yang id proyeknya harus cocok dengan lingkungannya.
 */
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

const ISSUER = 'https://oidc.vercel.com';
export type Identify = (own: string | undefined, sender: string) => Promise<string | null>;

interface Claims { owner: string; ownerId: string; project: string; projectId: string; environment: string }
async function verify(token: string, keys: JWTVerifyGetKey): Promise<Claims | null> {
  try {
    const { payload: p } = await jwtVerify(token, keys, { algorithms: ['RS256'], requiredClaims: ['exp', 'aud', 'sub'] });
    const c = { owner: p.owner, ownerId: p.owner_id, project: p.project, projectId: p.project_id, environment: p.environment };
    if (!Object.values(c).every((v) => typeof v === 'string' && v)) return null;
    if (p.iss !== ISSUER && p.iss !== `${ISSUER}/${c.owner as string}`) return null;
    return p.aud === `https://vercel.com/${c.owner as string}` ? (c as Claims) : null;
  } catch { return null; }
}
export function vercelIdentity(projectId: string | undefined, keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${ISSUER}/.well-known/jwks`), { timeoutDuration: 3000 })): Identify {
  return async (own, sender) => {
    if (!own || !projectId) return null; const [me, them] = await Promise.all([verify(own, keys), verify(sender, keys)]);
    return me && them && me.projectId === projectId && them.ownerId === me.ownerId && them.environment === 'production' ? them.project : null;
  };
}

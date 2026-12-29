import type { SupabaseClient } from '@supabase/supabase-js';
import type { Request, Response } from 'express';
import { getServiceClient, requireStaffPermission, setNoStoreHeaders } from '../../api/_auth.js';

/**
 * Lista de afiliados do painel. URL: /api/get-kiwify-affiliates
 *
 * Tem nome, e-mail e CPF/CNPJ: só responde à equipe com permissão de marketing. A lista salva fica
 * em SITE_Affiliates, que só o servidor lê, e recebe quem a Kiwify devolver a mais.
 */

export interface Affiliate {
  name: string;
  email: string;
  company: string;
  doc: string;
  status: string;
}

export interface KiwifyAffiliate {
  name?: string | null;
  email?: string | null;
  company_name?: string | null;
  company_cnpj?: string | null;
  director_cpf?: string | null;
  status?: string | null;
}

const KIWIFY_TIMEOUT_MS = 8_000;

/** A lista salva vale; da Kiwify entra só o e-mail que ainda não está nela. */
export function mergeAffiliates(saved: readonly Affiliate[], live: readonly KiwifyAffiliate[]): Affiliate[] {
  const known = new Set(saved.map((affiliate) => affiliate.email.toLowerCase()));
  const added = live
    .filter((affiliate) => affiliate.email && !known.has(affiliate.email.toLowerCase()))
    .map((affiliate) => ({
      name: affiliate.name || '',
      email: affiliate.email || '',
      company: affiliate.company_name || '',
      doc: affiliate.company_cnpj || affiliate.director_cpf || '',
      status: affiliate.status || 'active',
    }));
  return [...saved, ...added];
}

async function fetchKiwifyAffiliates(supabase: SupabaseClient): Promise<KiwifyAffiliate[]> {
  const { data: configs, error: configError } = await supabase
    .from('SITE_Config')
    .select('key, value')
    .in('key', ['kiwify_client_id', 'kiwify_client_secret', 'kiwify_account_id']);

  if (configError) throw configError;

  const configMap = Object.fromEntries((configs || []).map((cfg) => [cfg.key, cfg.value]));
  const client_id = configMap['kiwify_client_id'];
  const client_secret = configMap['kiwify_client_secret'];
  const account_id = configMap['kiwify_account_id'];

  if (!client_id || !client_secret || !account_id) return [];

  // Get OAuth access token
  const tokenResponse = await fetch('https://public-api.kiwify.com/v1/oauth/token', {
    method: 'POST',
    signal: AbortSignal.timeout(KIWIFY_TIMEOUT_MS),
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({
      client_id,
      client_secret,
    }),
  });

  if (!tokenResponse.ok) {
    const errText = await tokenResponse.text();
    console.error('[get-kiwify-affiliates] OAuth token error:', errText);
    throw new Error('KIWIFY_TOKEN_FAILED');
  }

  const tokenData = await tokenResponse.json() as any;
  const accessToken = tokenData.access_token;

  // Fetch affiliates from Kiwify
  const affiliatesResponse = await fetch('https://public-api.kiwify.com/v1/affiliates', {
    method: 'GET',
    signal: AbortSignal.timeout(KIWIFY_TIMEOUT_MS),
    headers: {
      'Authorization': `Bearer ${accessToken}`,
      'x-kiwify-account-id': account_id,
    },
  });

  if (!affiliatesResponse.ok) {
    const errText = await affiliatesResponse.text();
    console.error('[get-kiwify-affiliates] Affiliates fetch error:', errText);
    throw new Error('KIWIFY_AFFILIATES_FAILED');
  }

  const affiliatesData = await affiliatesResponse.json() as any;

  const list = affiliatesData.data || affiliatesData;
  return Array.isArray(list) ? list : [];
}

export default async function getKiwifyAffiliatesHandler(req: Request, res: Response) {
  setNoStoreHeaders(res);
  const staff = await requireStaffPermission(req, res, 'marketing_view');
  if (!staff) return;

  const supabase = getServiceClient();
  const { data: saved, error } = supabase
    ? await supabase.from('SITE_Affiliates').select('name, email, company, doc, status').order('name')
    : { data: null, error: new Error('SUPABASE_ENV_MISSING') };

  if (!supabase || error) {
    console.error('[get-kiwify-affiliates] Falha ao ler a lista salva:', error?.message);
    return res.status(500).json({ success: false, error: 'Falha ao consultar afiliados.' });
  }

  let live: KiwifyAffiliate[] = [];
  try {
    live = await fetchKiwifyAffiliates(supabase);
  } catch (err) {
    console.error('[get-kiwify-affiliates] Kiwify indisponível, seguindo com a lista salva:', err);
  }

  return res.status(200).json({ success: true, affiliates: mergeAffiliates(saved || [], live) });
}
